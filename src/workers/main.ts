import { fileURLToPath } from "node:url";
import { BullRunQueue } from "../bullmq-queue.js";
import { loadWorkerConfig } from "../config.js";
import { createPool } from "../db.js";
import { FakeGithubClient, type GithubClient } from "../github.js";
import { HttpGithubClient } from "../github-http.js";
import { FAKE_DEEP_LLM_MODEL, FakeLlmClient, type LlmClient } from "../llm.js";
import { OpenAiLlmClient } from "../llm-openai.js";
import type { ClassificationStageDeps } from "../services/classification-stage.js";
import { FakeClassifier } from "../services/classifier.js";
import { FAKE_DEEP_ANALYSIS_TEXT, LlmDeepAnalyzer } from "../services/deep-analyzer.js";
import { FAKE_ROOT_CAUSE_TEXT, LlmRootCauseAnalyzer } from "../services/root-cause-analyzer.js";
import type { FailureHandlingDeps } from "../services/test-stage.js";
import { downloadedSourceWorkspace } from "../services/test-workspace.js";
import { DEFAULT_RETRY_DELAYS } from "../services/llm-retry.js";
import { reconcileOnce } from "../services/reconcile.js";
import { processRunThroughTests } from "../services/run-pipeline.js";
import { NodeTestRunner } from "../test-runner.js";
import { startReconcileLoop } from "./reconcile-loop.js";
import { createRunWorker } from "./run-worker.js";

// npm run worker. GitHub·LLM(경량·고성능)은 PIPELINE_MODE=real일 때만 실제 API(기본은 가짜).
// 테스트: 가짜 모드는 샘플 저장소에서, 실제 모드는 작업마다 downloadSource(head SHA)로 받은 임시 폴더에서 실행한다.
// src/workers/와 dist/workers/ 둘 다 두 단계 위가 저장소 루트다.
const SAMPLE_REPO_DIR = fileURLToPath(new URL("../../test/fixtures/sample-repo/", import.meta.url));

const config = loadWorkerConfig();
const pool = createPool(config.databaseUrl);
// processRun 경로용(분류 단계 의존성이 있으면 쓰지 않는다). WorkerPipelineDeps가 요구해서 넘긴다
const classifier = new FakeClassifier();
const llm: LlmClient =
  config.llm.openai === null
    ? new FakeLlmClient()
    : new OpenAiLlmClient({
        apiKey: config.llm.openai.apiKey,
        model: config.llm.openai.lightModel,
        timeoutMs: config.llm.openai.timeoutMs,
      });
/** 고성능 모델 클라이언트. 가짜 모드는 용도(고성능 분석·원인 분석)별 기본 응답이 다르다 */
function deepLlmClient(fakeText: string): LlmClient {
  return config.llm.openai === null
    ? new FakeLlmClient(fakeText, FAKE_DEEP_LLM_MODEL)
    : new OpenAiLlmClient({
        apiKey: config.llm.openai.apiKey,
        model: config.llm.openai.deepModel,
        timeoutMs: config.llm.openai.timeoutMs,
      });
}
const deepLlm = deepLlmClient(FAKE_DEEP_ANALYSIS_TEXT);
const retry = { maxRetries: config.llm.maxRetries, ...DEFAULT_RETRY_DELAYS };
const classification: ClassificationStageDeps = {
  llm,
  deepAnalyzer: new LlmDeepAnalyzer({ pool, llm: deepLlm, retry, impactedFilesMax: config.llm.impactedFilesMax }),
  limits: { diffMaxBytes: config.llm.diffMaxBytes, dailyCallLimit: config.llm.dailyCallLimit },
  retry,
};
const github: GithubClient =
  config.github === null
    ? new FakeGithubClient()
    : new HttpGithubClient({ token: config.github.token, tarballLimits: config.github.tarballLimits });
const testRunner = new NodeTestRunner({ repoDir: SAMPLE_REPO_DIR, timeoutMs: config.testRunTimeoutMs });
const failureHandling: FailureHandlingDeps = {
  rootCauseAnalyzer: new LlmRootCauseAnalyzer({ pool, llm: deepLlmClient(FAKE_ROOT_CAUSE_TEXT), retry }),
  dailyCallLimit: config.llm.dailyCallLimit,
};
const log = (message: string, error?: unknown): void => {
  if (error === undefined) console.log(message);
  else console.error(message, error);
};

// 실제 모드: 작업마다 받은 소스 폴더에서 테스트(끝나면 삭제). 가짜 모드: 샘플 저장소(testRunner)
const workspace =
  config.pipelineMode === "real"
    ? downloadedSourceWorkspace({ github, timeoutMs: config.testRunTimeoutMs, log })
    : undefined;

// 재조정 작업의 재등록과, head 확인에서 새로 만든 작업의 등록에 쓴다
const queue = new BullRunQueue({ redisUrl: config.redisUrl });

const worker = createRunWorker({
  redisUrl: config.redisUrl,
  process: (runId) =>
    processRunThroughTests(
      { pool, classifier, classification, github, testRunner, failureHandling, ...(workspace === undefined ? {} : { workspace }), queue, log },
      runId,
    ),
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
