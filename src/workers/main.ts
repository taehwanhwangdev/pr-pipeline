import { fileURLToPath } from "node:url";
import { BullRunQueue } from "../bullmq-queue.js";
import { loadWorkerConfig } from "../config.js";
import { createPool } from "../db.js";
import { FakeGithubClient } from "../github.js";
import { FakeClassifier } from "../services/classifier.js";
import { reconcileOnce } from "../services/reconcile.js";
import { processRunThroughTests } from "../services/run-pipeline.js";
import { NodeTestRunner } from "../test-runner.js";
import { startReconcileLoop } from "./reconcile-loop.js";
import { createRunWorker } from "./run-worker.js";

// npm run worker. 분류(U6)·GitHub(U5)는 아직 가짜. 테스트는 샘플 저장소에서 실제로 실행한다.
// src/workers/와 dist/workers/ 둘 다 두 단계 위가 저장소 루트다.
const SAMPLE_REPO_DIR = fileURLToPath(new URL("../../test/fixtures/sample-repo/", import.meta.url));

const config = loadWorkerConfig();
const pool = createPool(config.databaseUrl);
const classifier = new FakeClassifier();
const github = new FakeGithubClient();
const testRunner = new NodeTestRunner({ repoDir: SAMPLE_REPO_DIR, timeoutMs: config.testRunTimeoutMs });
const log = (message: string, error?: unknown): void => {
  if (error === undefined) console.log(message);
  else console.error(message, error);
};

const worker = createRunWorker({
  redisUrl: config.redisUrl,
  process: (runId) => processRunThroughTests({ pool, classifier, github, testRunner, log }, runId),
  log,
});
// 재조정 작업: 오래된 대기 작업 재등록 + 멈춘 처리 중 작업 실패 처리 (spec 3절)
const queue = new BullRunQueue({ redisUrl: config.redisUrl });
const reconcileLoop = startReconcileLoop({
  intervalMs: config.reconcileIntervalMs,
  runOnce: () =>
    reconcileOnce(
      { pool, queue, log },
      { stuckRunTimeoutMs: config.stuckRunTimeoutMs, queuedAgeMs: config.reconcileQueuedAgeMs },
    ),
  log,
});
log("worker started");

async function shutdown(signal: string): Promise<void> {
  log(`${signal}: 처리 중인 작업이 끝나면 종료`);
  await reconcileLoop.stop();
  await worker.close();
  await queue.close();
  await pool.end();
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    shutdown(signal).catch((err: unknown) => {
      log("종료 실패", err);
      process.exitCode = 1;
    });
  });
}
