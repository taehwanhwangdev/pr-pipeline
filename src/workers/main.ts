import { fileURLToPath } from "node:url";
import { BullRunQueue } from "../bullmq-queue.js";
import { loadWorkerConfig } from "../config.js";
import { createPool } from "../db.js";
import { FakeGithubClient, type GithubClient } from "../github.js";
import { HttpGithubClient } from "../github-http.js";
import { FakeClassifier } from "../services/classifier.js";
import { reconcileOnce } from "../services/reconcile.js";
import { processRunThroughTests } from "../services/run-pipeline.js";
import { NodeTestRunner } from "../test-runner.js";
import { startReconcileLoop } from "./reconcile-loop.js";
import { createRunWorker } from "./run-worker.js";

// npm run worker. 분류(U6)는 아직 가짜. GitHub은 PIPELINE_MODE=real일 때만 실제 API(기본은 가짜).
// 테스트는 샘플 저장소에서 실제로 실행한다(PR 소스 받기 downloadSource는 아직 연결하지 않음).
// src/workers/와 dist/workers/ 둘 다 두 단계 위가 저장소 루트다.
const SAMPLE_REPO_DIR = fileURLToPath(new URL("../../test/fixtures/sample-repo/", import.meta.url));

const config = loadWorkerConfig();
const pool = createPool(config.databaseUrl);
const classifier = new FakeClassifier();
const github: GithubClient =
  config.github === null
    ? new FakeGithubClient()
    : new HttpGithubClient({ token: config.github.token, tarballLimits: config.github.tarballLimits });
const testRunner = new NodeTestRunner({ repoDir: SAMPLE_REPO_DIR, timeoutMs: config.testRunTimeoutMs });
const log = (message: string, error?: unknown): void => {
  if (error === undefined) console.log(message);
  else console.error(message, error);
};

// 재조정 작업의 재등록과, head 확인에서 새로 만든 작업의 등록에 쓴다
const queue = new BullRunQueue({ redisUrl: config.redisUrl });

const worker = createRunWorker({
  redisUrl: config.redisUrl,
  process: (runId) => processRunThroughTests({ pool, classifier, github, testRunner, queue, log }, runId),
  log,
});
// 재조정 작업: 오래된 대기 작업 재등록 + 멈춘 처리 중 작업 실패 처리 (spec 3절)
const reconcileLoop = startReconcileLoop({
  intervalMs: config.reconcileIntervalMs,
  runOnce: () =>
    reconcileOnce(
      { pool, queue, log },
      { stuckRunTimeoutMs: config.stuckRunTimeoutMs, queuedAgeMs: config.reconcileQueuedAgeMs },
    ),
  log,
});
log(`worker started (mode: ${config.pipelineMode})`);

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
