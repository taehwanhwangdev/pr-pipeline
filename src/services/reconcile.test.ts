import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { insertRunWithStatus, runStatus } from "../../test/helpers/db.js";
import { uniqueRepo } from "../../test/helpers/github.js";
import { FakeRunQueue, jobIdForRun } from "../queue.js";
import type { RunStatus } from "../run-status.js";
import { reconcileOnce, type ReconcileOptions } from "./reconcile.js";
import { transitionRun } from "./run-status-service.js";

// spec 3절 Q1·Q4. 실제 테스트 DB + FakeRunQueue. 기다리지 않고 status_changed_at을 과거로 옮겨서 확인한다.
// 재조정 작업은 DB 전체를 훑으므로, 같은 DB를 쓰는 다른 테스트의 작업(방금 만든 작업)이 걸리지 않게
// 기준 시간을 1시간으로 두고 이 파일의 작업만 그보다 과거로 옮긴다.

const HOUR_MS = 60 * 60 * 1000;
const OPTIONS: ReconcileOptions = { stuckRunTimeoutMs: HOUR_MS, queuedAgeMs: HOUR_MS };

let pool: pg.Pool;
const logs: string[] = [];
const log = (message: string): void => {
  logs.push(message);
};

beforeAll(() => {
  pool = new pg.Pool({ connectionString: inject("testDatabaseUrl") });
});

afterAll(async () => {
  await pool.end();
});

/** 상태 변경 시각을 ms만큼 과거로 옮긴다(시간이 지난 상황 흉내) */
async function ageRun(runId: string, ms: number): Promise<void> {
  await pool.query(
    `UPDATE pipeline_runs SET status_changed_at = now() - $2::bigint * interval '1 millisecond' WHERE id = $1`,
    [runId, ms],
  );
}

async function failureReason(runId: string): Promise<string | null> {
  const res = await pool.query<{ reason: string | null }>(
    `SELECT failure_reason AS reason FROM pipeline_runs WHERE id = $1`,
    [runId],
  );
  const row = res.rows[0];
  if (row === undefined) throw new Error(`run ${runId} not found`);
  return row.reason;
}

async function insertAgedRun(status: RunStatus, ageMs: number): Promise<string> {
  const runId = await insertRunWithStatus(pool, uniqueRepo(), status);
  await ageRun(runId, ageMs);
  return runId;
}

describe("reconcileOnce", () => {
  it("Q1 큐 등록이 빠진 오래된 대기 작업 → 큐에 다시 등록, 상태는 대기 그대로", async () => {
    const stale = await insertAgedRun("queued", 2 * HOUR_MS);
    const fresh = await insertAgedRun("queued", HOUR_MS / 2);
    const queue = new FakeRunQueue();

    const result = await reconcileOnce({ pool, queue, log }, OPTIONS);

    expect(result.requeued).toContain(stale);
    expect(queue.jobIds).toContain(jobIdForRun(stale));
    expect(result.requeued).not.toContain(fresh);
    expect(queue.jobIds).not.toContain(jobIdForRun(fresh));
    expect((await runStatus(pool, stale)).status).toBe("queued");
  });

  it("큐 등록이 실패해도 멈추지 않고 대기 상태 그대로 둔다(다음 회차에 다시 시도)", async () => {
    const stale = await insertAgedRun("queued", 2 * HOUR_MS);
    const queue = new FakeRunQueue();
    queue.failWith();

    const result = await reconcileOnce({ pool, queue, log }, OPTIONS);

    expect(result.enqueueFailed).toContain(stale);
    expect((await runStatus(pool, stale)).status).toBe("queued");
  });

  it("Q4 처리 중 상태 + 기준 초과 → 실패, 사유 'timeout'", async () => {
    const stuck: Partial<Record<RunStatus, string>> = {};
    for (const status of ["classifying", "analyzing", "testing"] as const) {
      stuck[status] = await insertAgedRun(status, 2 * HOUR_MS);
    }

    const result = await reconcileOnce({ pool, queue: new FakeRunQueue(), log }, OPTIONS);

    for (const [status, runId] of Object.entries(stuck)) {
      expect(result.failed, status).toContain(runId);
      expect((await runStatus(pool, runId)).status, status).toBe("failed");
      expect(await failureReason(runId), status).toBe("timeout");
    }
  });

  it("Q4 처리 중 상태 + 기준 미만 → 그대로", async () => {
    const runIds = new Map<RunStatus, string>();
    for (const status of ["classifying", "analyzing", "testing"] as const) {
      runIds.set(status, await insertAgedRun(status, HOUR_MS / 2));
    }

    const result = await reconcileOnce({ pool, queue: new FakeRunQueue(), log }, OPTIONS);

    for (const [status, runId] of runIds) {
      expect(result.failed, status).not.toContain(runId);
      expect((await runStatus(pool, runId)).status, status).toBe(status);
      expect(await failureReason(runId), status).toBeNull();
    }
  });

  it("승인 대기·승인됨·거절됨·밀려남·실패는 오래돼도 그대로, 큐에도 넣지 않는다", async () => {
    const untouched = ["awaiting_approval", "approved", "rejected", "superseded", "failed"] as const;
    const runIds = new Map<RunStatus, string>();
    for (const status of untouched) {
      runIds.set(status, await insertAgedRun(status, 30 * 24 * HOUR_MS));
    }
    const queue = new FakeRunQueue();

    const result = await reconcileOnce({ pool, queue, log }, OPTIONS);

    for (const [status, runId] of runIds) {
      expect(result.failed, status).not.toContain(runId);
      expect(queue.jobIds, status).not.toContain(jobIdForRun(runId));
      expect((await runStatus(pool, runId)).status, status).toBe(status);
    }
  });

  it("재조정 작업이 실패로 바꾼 뒤 워커가 다음 상태로 전이하려 하면 false", async () => {
    const runId = await insertAgedRun("testing", 2 * HOUR_MS);

    await reconcileOnce({ pool, queue: new FakeRunQueue(), log }, OPTIONS);
    expect((await runStatus(pool, runId)).status).toBe("failed");

    // 멈춘 줄 알았던 워커가 뒤늦게 테스트를 끝내고 다음 단계로 가려는 상황
    await expect(transitionRun(pool, runId, "testing", "awaiting_approval")).resolves.toBe(false);
    await expect(transitionRun(pool, runId, "testing", "analyzing")).resolves.toBe(false);
    expect((await runStatus(pool, runId)).status).toBe("failed");
  });
});
