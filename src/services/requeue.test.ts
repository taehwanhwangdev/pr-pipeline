import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { insertRunWithStatus, runStatus } from "../../test/helpers/db.js";
import { uniqueRepo } from "../../test/helpers/github.js";
import { FakeRunQueue, jobIdForRun } from "../queue.js";
import { requeueRun } from "./requeue.js";

// spec 3절 Q5. 실제 테스트 DB + FakeRunQueue.

let pool: pg.Pool;

beforeAll(() => {
  pool = new pg.Pool({ connectionString: inject("testDatabaseUrl") });
});

afterAll(async () => {
  await pool.end();
});

async function setReanalysisCount(runId: string, count: number): Promise<void> {
  await pool.query(`UPDATE pipeline_runs SET reanalysis_count = $2 WHERE id = $1`, [runId, count]);
}

async function setTimedOut(runId: string): Promise<void> {
  await pool.query(`UPDATE pipeline_runs SET failure_reason = 'timeout' WHERE id = $1`, [runId]);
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

async function reanalysisCount(runId: string): Promise<number> {
  const res = await pool.query<{ count: number }>(
    `SELECT reanalysis_count AS count FROM pipeline_runs WHERE id = $1`,
    [runId],
  );
  const count = res.rows[0]?.count;
  if (count === undefined) throw new Error(`run ${runId} not found`);
  return count;
}

describe("requeueRun", () => {
  it("Q5 실패 → 대기 + 재분석 횟수 0 + 실패 사유 NULL + 큐 등록", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "failed");
    await setReanalysisCount(runId, 2);
    await setTimedOut(runId);
    const queue = new FakeRunQueue();

    await expect(requeueRun({ pool, queue }, runId)).resolves.toEqual({ outcome: "requeued" });

    expect((await runStatus(pool, runId)).status).toBe("queued");
    expect(await reanalysisCount(runId)).toBe(0);
    expect(await failureReason(runId)).toBeNull();
    expect(queue.jobIds).toEqual([jobIdForRun(runId)]);
  });

  it("큐 등록이 실패해도 대기·재분석 횟수 0·사유 NULL은 커밋된 채로 남는다(재조정 작업이 다시 등록)", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "failed");
    await setReanalysisCount(runId, 1);
    await setTimedOut(runId);
    const queue = new FakeRunQueue();
    queue.failWith();

    const result = await requeueRun({ pool, queue }, runId);

    expect(result.outcome).toBe("enqueue_failed");
    expect((await runStatus(pool, runId)).status).toBe("queued");
    expect(await reanalysisCount(runId)).toBe(0);
    expect(await failureReason(runId)).toBeNull();
  });

  it("실패가 아닌 작업 → 거부, 현재 상태를 알려 주고 상태·재분석 횟수 그대로", async () => {
    for (const status of ["queued", "testing", "awaiting_approval", "approved", "superseded"] as const) {
      const runId = await insertRunWithStatus(pool, uniqueRepo(), status);
      await setReanalysisCount(runId, 1);
      const queue = new FakeRunQueue();

      await expect(requeueRun({ pool, queue }, runId), status).resolves.toEqual({ outcome: "not_failed", status });

      expect((await runStatus(pool, runId)).status, status).toBe(status);
      expect(await reanalysisCount(runId), status).toBe(1);
      expect(queue.jobIds, status).toEqual([]);
    }
  });

  it("없는 작업 → not_found, 큐에 넣지 않음", async () => {
    const queue = new FakeRunQueue();

    await expect(requeueRun({ pool, queue }, "999999999")).resolves.toEqual({ outcome: "not_found" });
    expect(queue.jobIds).toEqual([]);
  });
});
