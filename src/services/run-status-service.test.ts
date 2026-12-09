import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { delayEveryQuery, insertRunWithStatus, runStatus } from "../../test/helpers/db.js";
import { uniqueRepo } from "../../test/helpers/github.js";
import { DisallowedTransitionError, TERMINAL_STATUSES, type RunStatus } from "../run-status.js";
import { transitionRun } from "./run-status-service.js";

// spec 2절 S1~S4. 서비스(허용 전이 확인 + 트랜잭션) → repository(transitionStatus) → 테스트 DB.

const CONCURRENCY_ROUNDS = 20;

let pool: pg.Pool;

beforeAll(() => {
  pool = new pg.Pool({ connectionString: inject("testDatabaseUrl"), max: 10 });
});

afterAll(async () => {
  await pool.end();
});

describe("transitionRun", () => {
  it("예상한 상태이면 바꾸고 true, 상태 변경 시각도 갱신한다", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "queued");
    const before = await runStatus(pool, runId);

    await expect(transitionRun(pool, runId, "queued", "classifying")).resolves.toBe(true);

    const after = await runStatus(pool, runId);
    expect(after.status).toBe("classifying");
    expect(after.statusChangedAt.getTime()).toBeGreaterThan(before.statusChangedAt.getTime());
  });

  it("예상과 다른 상태이면 바꾸지 않고 false", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "testing");

    await expect(transitionRun(pool, runId, "queued", "classifying")).resolves.toBe(false);
    expect((await runStatus(pool, runId)).status).toBe("testing");
  });

  it("없는 작업이면 false", async () => {
    await expect(transitionRun(pool, "999999999", "queued", "classifying")).resolves.toBe(false);
  });

  it("S1 허용되지 않은 전이 → SQL 실행 전에 거부, 변경 없음", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "queued");
    const connect = vi.spyOn(pool, "connect");
    try {
      await expect(transitionRun(pool, runId, "queued", "testing")).rejects.toThrow(DisallowedTransitionError);
      expect(connect).not.toHaveBeenCalled();
    } finally {
      connect.mockRestore();
    }
    expect((await runStatus(pool, runId)).status).toBe("queued");
  });

  it("S3 밀려난 작업은 다음 단계로 못 감", async () => {
    // 분류하는 동안 밀려난 상황: 워커는 아직 분류 중이라고 생각하고 다음 전이를 시도한다
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "superseded");

    await expect(transitionRun(pool, runId, "classifying", "testing")).resolves.toBe(false);
    await expect(transitionRun(pool, runId, "queued", "classifying")).resolves.toBe(false);
    expect((await runStatus(pool, runId)).status).toBe("superseded");
  });

  it("S4 끝 상태는 바뀌지 않음 (실패 → 대기 CLI 제외)", async () => {
    for (const terminal of TERMINAL_STATUSES) {
      const runId = await insertRunWithStatus(pool, uniqueRepo(), terminal);

      // 끝 상태에서 출발하는 전이는 목록에서 거부된다
      const anyOther: RunStatus = terminal === "failed" ? "testing" : "queued";
      await expect(transitionRun(pool, runId, terminal, anyOther)).rejects.toThrow(DisallowedTransitionError);
      // 끝난 줄을 처리 중이라고 잘못 알고 있는 워커도 바꾸지 못한다
      await expect(transitionRun(pool, runId, "testing", "awaiting_approval")).resolves.toBe(false);

      expect((await runStatus(pool, runId)).status, terminal).toBe(terminal);
    }

    // 예외: 실패 → 대기 (수동 재처리)
    const failedId = await insertRunWithStatus(pool, uniqueRepo(), "failed");
    await expect(transitionRun(pool, failedId, "failed", "queued")).resolves.toBe(true);
    expect((await runStatus(pool, failedId)).status).toBe("queued");
  });
});

describe("동시성 (쿼리마다 지연을 넣은 연결 풀)", () => {
  let slowPool: pg.Pool;

  beforeAll(() => {
    slowPool = new pg.Pool({ connectionString: inject("testDatabaseUrl"), max: 10 });
    delayEveryQuery(slowPool, 5);
  });

  afterAll(async () => {
    await slowPool.end();
  });

  it(`S2 두 워커가 같은 작업을 동시에 전이 → 1번만 성공 (${String(CONCURRENCY_ROUNDS)}회 반복)`, async () => {
    for (let round = 0; round < CONCURRENCY_ROUNDS; round++) {
      const runId = await insertRunWithStatus(slowPool, uniqueRepo(), "queued");

      const results = await Promise.all([
        transitionRun(slowPool, runId, "queued", "classifying"),
        transitionRun(slowPool, runId, "queued", "classifying"),
      ]);

      expect(results.filter(Boolean), `round ${String(round)}`).toHaveLength(1);
      expect((await runStatus(slowPool, runId)).status).toBe("classifying");
    }
  }, 30_000);
});
