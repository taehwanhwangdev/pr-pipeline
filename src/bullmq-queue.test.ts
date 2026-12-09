import type { Worker } from "bullmq";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { insertRunWithStatus, runStatus } from "../test/helpers/db.js";
import { uniqueRepo } from "../test/helpers/github.js";
import { testRedisUrl, uniqueQueueName } from "../test/helpers/redis.js";
import { BullRunQueue } from "./bullmq-queue.js";
import { jobIdForRun } from "./queue.js";
import { FakeClassifier } from "./services/classifier.js";
import { processRun, type ProcessRunResult } from "./services/run-pipeline.js";
import { createRunWorker } from "./workers/run-worker.js";

// spec 3절 Q2·Q6. docker compose의 Redis를 쓴다. 테스트마다 큐 이름을 달리하고 끝나면 큐를 지운다.

const JOB_TIMEOUT_MS = 5_000;

let queueName: string;
let queue: BullRunQueue;
let worker: Worker | undefined;

beforeEach(async () => {
  queueName = uniqueQueueName();
  queue = new BullRunQueue({ redisUrl: testRedisUrl(), queueName });
  await queue.waitUntilReady();
});

afterEach(async () => {
  await worker?.close();
  worker = undefined;
  await queue.queue.obliterate({ force: true });
  await queue.close();
});

/** 워커가 다음 작업 하나를 끝낼 때까지 기다린다. 실패하면 그 오류로 reject */
function nextJobDone(target: Worker): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("작업 처리 대기 시간 초과"));
    }, JOB_TIMEOUT_MS);
    const onCompleted = (job: { id?: string | undefined }): void => {
      cleanup();
      resolve(job.id);
    };
    const onFailed = (_job: unknown, err: Error): void => {
      cleanup();
      reject(err);
    };
    function cleanup(): void {
      clearTimeout(timer);
      target.off("completed", onCompleted);
      target.off("failed", onFailed);
    }
    target.on("completed", onCompleted);
    target.on("failed", onFailed);
  });
}

describe("BullRunQueue", () => {
  it("작업 ID run-<id>, 데이터 없음, 완료·실패 자동 제거, 재시도 끔", async () => {
    await queue.enqueue("42");

    const job = await queue.queue.getJob(jobIdForRun("42"));
    expect(job?.id).toBe("run-42");
    expect(job?.data).toEqual({});
    expect(job?.opts).toMatchObject({ removeOnComplete: true, removeOnFail: true, attempts: 1 });
  });

  it("Q2 큐에 남아 있는 작업 ID 두 번 등록 → 1개", async () => {
    await queue.enqueue("7");
    await queue.enqueue("7");

    const counts = await queue.queue.getJobCounts("waiting", "active", "delayed");
    expect(Object.values(counts).reduce((sum, n) => sum + n, 0)).toBe(1);
  });

  it("Q6 완료되어 큐에서 지워진 작업 ID를 다시 등록 → 큐에 들어가서 다시 전달된다", async () => {
    const delivered: string[] = [];
    worker = createRunWorker({
      redisUrl: testRedisUrl(),
      queueName,
      process: (runId) => {
        delivered.push(runId);
        return Promise.resolve();
      },
      log: () => undefined,
    });

    let done = nextJobDone(worker);
    await queue.enqueue("9");
    await done;
    expect(await queue.queue.getJob(jobIdForRun("9"))).toBeUndefined();

    done = nextJobDone(worker);
    await queue.enqueue("9");
    await done;
    expect(delivered).toEqual(["9", "9"]);
  });

  it("실패한 작업도 큐에서 지워지고, 재시도하지 않는다", async () => {
    let calls = 0;
    worker = createRunWorker({
      redisUrl: testRedisUrl(),
      queueName,
      process: () => {
        calls++;
        return Promise.reject(new Error("boom"));
      },
      log: () => undefined,
    });

    const done = nextJobDone(worker);
    await queue.enqueue("10");
    await expect(done).rejects.toThrow("boom");

    expect(await queue.queue.getJob(jobIdForRun("10"))).toBeUndefined();
    expect(calls).toBe(1);
  });
});

describe("워커 + DB (Q6)", () => {
  let pool: pg.Pool;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: inject("testDatabaseUrl"), max: 5 });
  });

  afterAll(async () => {
    await pool.end();
  });

  it("Q6 다시 등록된 작업이 와도 상태가 대기가 아니면 워커는 손을 뗀다", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "queued");
    const classifier = new FakeClassifier();
    const results: ProcessRunResult[] = [];
    worker = createRunWorker({
      redisUrl: testRedisUrl(),
      queueName,
      process: async (id) => {
        results.push(await processRun({ pool, classifier, log: () => undefined }, id));
      },
      log: () => undefined,
    });

    let done = nextJobDone(worker);
    await queue.enqueue(runId);
    await done;
    expect((await runStatus(pool, runId)).status).toBe("testing");

    done = nextJobDone(worker);
    await queue.enqueue(runId);
    await done;

    expect(results).toEqual([{ outcome: "advanced", status: "testing" }, { outcome: "skipped" }]);
    expect(classifier.calls).toEqual([runId]);
    expect((await runStatus(pool, runId)).status).toBe("testing");
  });
});
