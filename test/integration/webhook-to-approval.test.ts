import { randomUUID } from "node:crypto";
import type { Worker } from "bullmq";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createApp } from "../../src/app.js";
import { BullRunQueue } from "../../src/bullmq-queue.js";
import { FakeGithubClient } from "../../src/github.js";
import { FakeClassifier } from "../../src/services/classifier.js";
import { processRunThroughTests } from "../../src/services/run-pipeline.js";
import { NodeTestRunner } from "../../src/test-runner.js";
import { createRunWorker } from "../../src/workers/run-worker.js";
import { runsFor } from "../helpers/db.js";
import { ALLOWED_LOGIN, TEST_SECRET, pullRequestPayload, sendWebhook, sha, uniqueRepo } from "../helpers/github.js";
import { startServer, type TestServer } from "../helpers/http.js";
import { testRedisUrl, uniqueQueueName } from "../helpers/redis.js";
import { ROOMY_TIMEOUT_MS, SAMPLE_REPO_DIR, attemptsFor } from "../helpers/sample-repo.js";

// spec 9절 E1 축약판: 웹훅 → 큐(BullMQ) → 워커(분류 → 테스트) → 승인 대기. LLM·Slack·커밋 상태 제외.
// 실제 Express 앱 + 실제 BullMQ(docker compose의 Redis) + 실제 워커 + 테스트 DB.
// 바뀐 파일은 가짜 GitHub(샘플 저장소의 통과하는 파일), 분류는 가짜 구현.

/** 워커 처리를 기다리는 상한. 샘플 저장소 테스트 1개 실행(수백 ms)보다 넉넉하게 */
const WAIT_LIMIT_MS = 15_000;
const POLL_INTERVAL_MS = 50;
/** 처리 중이 아닌 상태: 여기에 닿으면 더 기다려도 바뀌지 않는다 */
const SETTLED_STATUSES = ["awaiting_approval", "approved", "rejected", "failed", "superseded"];

let pool: pg.Pool;
let queueName: string;
let queue: BullRunQueue;
let worker: Worker;
let server: TestServer;
const workerErrors: unknown[] = [];

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: inject("testDatabaseUrl"), max: 10 });
  // 큐 이름을 테스트마다 달리해서 다른 테스트·개발용 워커와 겹치지 않게 한다
  queueName = uniqueQueueName();
  queue = new BullRunQueue({ redisUrl: testRedisUrl(), queueName });
  await queue.waitUntilReady();

  const app = createApp({
    config: { webhookSecret: TEST_SECRET, webhookBodyLimit: "1mb", allowedGithubLogins: new Set([ALLOWED_LOGIN]) },
    pool,
    queue,
    log: (message, error) => workerErrors.push({ message, error }),
  });
  server = await startServer(app);

  const deps = {
    pool,
    classifier: new FakeClassifier(),
    github: new FakeGithubClient(["src/math.ts"]),
    testRunner: new NodeTestRunner({ repoDir: SAMPLE_REPO_DIR, timeoutMs: ROOMY_TIMEOUT_MS }),
    log: () => undefined,
  };
  worker = createRunWorker({
    redisUrl: testRedisUrl(),
    queueName,
    process: (runId) => processRunThroughTests(deps, runId),
    log: (message, error) => workerErrors.push({ message, error }),
  });
  await worker.waitUntilReady();
});

afterAll(async () => {
  // 받는 쪽부터 닫는다: 서버(새 웹훅) → 워커(처리 중 작업이 끝날 때까지 기다림) → 큐 비우고 닫기 → DB
  await server.close();
  await worker.close();
  await queue.queue.obliterate({ force: true });
  await queue.close();
  await pool.end();
});

/** 작업이 처리 중이 아닌 상태에 닿을 때까지 DB를 폴링한다. 상한을 넘으면 마지막 상태와 함께 실패 */
async function waitForSettledRun(repo: string): Promise<{ runs: Awaited<ReturnType<typeof runsFor>>; at: number }> {
  const deadline = performance.now() + WAIT_LIMIT_MS;
  let runs = await runsFor(pool, repo);
  while (performance.now() < deadline) {
    if (runs.length > 0 && runs.every((run) => SETTLED_STATUSES.includes(run.status))) {
      return { runs, at: performance.now() };
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    runs = await runsFor(pool, repo);
  }
  throw new Error(`${String(WAIT_LIMIT_MS)}ms 안에 처리가 끝나지 않음: ${JSON.stringify(runs)}`);
}

describe("E1 축약판: 웹훅 → 승인 대기", () => {
  it("서명한 pull_request opened 1건 → 202 → 작업 1개 승인 대기 + test_run 통과 1줄", async () => {
    const repo = uniqueRepo();
    const payload = pullRequestPayload({ repo, headSha: sha("e") });

    const sentAt = performance.now();
    const res = await sendWebhook(server.url, payload, { deliveryId: randomUUID() });
    expect(res.status).toBe(202);

    const { runs, at } = await waitForSettledRun(repo);

    expect(runs).toHaveLength(1);
    const [run] = runs;
    expect(run).toMatchObject({ prNumber: 1, headSha: sha("e"), status: "awaiting_approval" });

    const attempts = await attemptsFor(pool, run?.id ?? "");
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      kind: "test_run",
      result: "passed",
      detail: { mode: "selected", selectedTests: ["src/math.test.ts"] },
    });
    expect(workerErrors).toEqual([]);

    // 지연 측정: 클라이언트 기준(전송 → 폴링으로 확인, 폴링 간격만큼 늦게 잡힘)과 DB 기준(작업 생성 → 마지막 전이)
    const db = await pool.query<{ ms: number }>(
      `SELECT round(extract(epoch FROM status_changed_at - created_at) * 1000)::int AS ms
         FROM pipeline_runs WHERE id = $1`,
      [run?.id],
    );
    console.log(
      `[E1] 웹훅 수신 → 승인 대기: ${String(Math.round(at - sentAt))}ms (전송~폴링 확인), ` +
        `${String(db.rows[0]?.ms)}ms (DB: 작업 생성~승인 대기 전이), 테스트 실행 ${String(attempts[0]?.durationMs)}ms`,
    );
  }, WAIT_LIMIT_MS + 5_000);
});
