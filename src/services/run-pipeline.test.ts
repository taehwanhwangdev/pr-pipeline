import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { delayEveryQuery, forceRunStatus, insertRunWithStatus, runStatus } from "../../test/helpers/db.js";
import { uniqueRepo } from "../../test/helpers/github.js";
import { PROCESSING_STATUSES, TERMINAL_STATUSES } from "../run-status.js";
import { FakeClassifier, type Classification, type Classifier } from "./classifier.js";
import { processRun, type RunPipelineDeps } from "./run-pipeline.js";

// 워커 흐름 (spec 3절). BullMQ 없이 processRun을 직접 부른다. 큐를 거치는 Q6은 bullmq-queue.test.ts.

const CONCURRENCY_ROUNDS = 20;

let pool: pg.Pool;

beforeAll(() => {
  pool = new pg.Pool({ connectionString: inject("testDatabaseUrl"), max: 10 });
});

afterAll(async () => {
  await pool.end();
});

function depsWith(target: pg.Pool, classifier: Classifier = new FakeClassifier()): RunPipelineDeps & { logs: string[] } {
  const logs: string[] = [];
  return { pool: target, classifier, log: (message) => logs.push(message), logs };
}

describe("processRun", () => {
  it("대기 → 분류 중 → (가짜 분류: 고성능 분석 불필요) → 테스트 중에서 멈춘다", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "queued");
    const classifier = new FakeClassifier();

    await expect(processRun(depsWith(pool, classifier), runId)).resolves.toEqual({
      outcome: "advanced",
      status: "testing",
    });
    expect(classifier.calls).toEqual([runId]);
    expect((await runStatus(pool, runId)).status).toBe("testing");
  });

  it("Q3 같은 작업이 두 번 전달됨 → 1번만 처리", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "queued");
    const classifier = new FakeClassifier();
    const deps = depsWith(pool, classifier);

    await processRun(deps, runId);
    await expect(processRun(deps, runId)).resolves.toEqual({ outcome: "skipped" });

    expect(classifier.calls).toHaveLength(1);
    expect((await runStatus(pool, runId)).status).toBe("testing");
    expect(deps.logs.some((line) => line.includes("손 뗌"))).toBe(true);
  });

  it("Q3 처리 중 상태로 다시 전달된 작업 → 손 뗌 (상태 그대로, 분류 안 함)", async () => {
    for (const status of PROCESSING_STATUSES) {
      const runId = await insertRunWithStatus(pool, uniqueRepo(), status);
      const classifier = new FakeClassifier();

      await expect(processRun(depsWith(pool, classifier), runId), status).resolves.toEqual({ outcome: "skipped" });
      expect(classifier.calls, status).toEqual([]);
      expect((await runStatus(pool, runId)).status, status).toBe(status);
    }
  });

  it("끝 상태로 전달된 작업 → 손 뗌", async () => {
    for (const status of [...TERMINAL_STATUSES, "awaiting_approval"]) {
      const runId = await insertRunWithStatus(pool, uniqueRepo(), status);
      const classifier = new FakeClassifier();

      await expect(processRun(depsWith(pool, classifier), runId), status).resolves.toEqual({ outcome: "skipped" });
      expect(classifier.calls, status).toEqual([]);
      expect((await runStatus(pool, runId)).status, status).toBe(status);
    }
  });

  it("S3 분류하는 동안 밀려남 → 다음 단계로 못 가고 손 뗌", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "queued");
    // 분류(오래 걸리는 단계) 도중에 새 SHA 웹훅이 와서 밀려난 상황
    const supersedingClassifier: Classifier = {
      async classify(id): Promise<Classification> {
        await forceRunStatus(pool, id, "superseded");
        return "deep_analysis_not_needed";
      },
    };

    await expect(processRun(depsWith(pool, supersedingClassifier), runId)).resolves.toEqual({
      outcome: "abandoned",
      at: "classifying",
    });
    expect((await runStatus(pool, runId)).status).toBe("superseded");
  });

  it("분류하는 동안 트랜잭션·잠금을 잡고 있지 않다 (다른 연결이 같은 줄을 바로 바꿀 수 있음)", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "queued");
    let changedDuringClassify = false;
    const classifier: Classifier = {
      async classify(id): Promise<Classification> {
        // 줄 잠금이 남아 있으면 이 UPDATE는 잠금 대기로 멈춘다. lock_timeout으로 바로 실패하게 한다.
        const client = await pool.connect();
        try {
          await client.query("SET lock_timeout = '500ms'");
          await client.query("UPDATE pipeline_runs SET status_changed_at = now() WHERE id = $1", [id]);
          changedDuringClassify = true;
        } finally {
          await client.query("RESET lock_timeout");
          client.release();
        }
        return "deep_analysis_not_needed";
      },
    };

    await processRun(depsWith(pool, classifier), runId);
    expect(changedDuringClassify).toBe(true);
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

  it(`Q3 같은 작업이 두 워커에 동시에 전달됨 → 1번만 처리 (${String(CONCURRENCY_ROUNDS)}회 반복)`, async () => {
    for (let round = 0; round < CONCURRENCY_ROUNDS; round++) {
      const runId = await insertRunWithStatus(slowPool, uniqueRepo(), "queued");
      const classifier = new FakeClassifier();
      const deps = depsWith(slowPool, classifier);

      const results = await Promise.all([processRun(deps, runId), processRun(deps, runId)]);

      expect(results.filter((r) => r.outcome === "advanced"), `round ${String(round)}`).toHaveLength(1);
      expect(results.filter((r) => r.outcome === "skipped")).toHaveLength(1);
      expect(classifier.calls).toHaveLength(1);
      expect((await runStatus(slowPool, runId)).status).toBe("testing");
    }
  }, 30_000);
});
