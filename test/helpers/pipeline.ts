import type { Worker } from "bullmq";
import pg from "pg";
import { FakeApprovalNotifier } from "../../src/approval-notifier.js";
import { createApp } from "../../src/app.js";
import { BullRunQueue } from "../../src/bullmq-queue.js";
import { FakeGithubClient } from "../../src/github.js";
import { FAKE_DEEP_LLM_MODEL, FakeLlmClient, type LlmClient } from "../../src/llm.js";
import { processRunWithApproval } from "../../src/services/approval-service.js";
import type { ClassificationStageDeps } from "../../src/services/classification-stage.js";
import { FakeClassifier } from "../../src/services/classifier.js";
import { FAKE_DEEP_ANALYSIS_TEXT, LlmDeepAnalyzer } from "../../src/services/deep-analyzer.js";
import type { RetryPolicy, RetryTiming } from "../../src/services/llm-retry.js";
import { FAKE_ROOT_CAUSE_TEXT, LlmRootCauseAnalyzer } from "../../src/services/root-cause-analyzer.js";
import type { ProcessRunThroughTestsResult } from "../../src/services/run-pipeline.js";
import { NodeTestRunner } from "../../src/test-runner.js";
import { createRunWorker } from "../../src/workers/run-worker.js";
import { ALLOWED_LOGIN, TEST_SECRET } from "./github.js";
import { startServer, type TestServer } from "./http.js";
import { testRedisUrl, uniqueQueueName } from "./redis.js";
import { ROOMY_TIMEOUT_MS, SAMPLE_REPO_DIR } from "./sample-repo.js";

// 통합 테스트(spec 9절 E2~E5)용 파이프라인: 실제 Express 앱 + 실제 BullMQ(docker compose의 Redis) + 실제 워커 + 테스트 DB.
// 워커 흐름은 src/workers/main.ts와 같은 조립(processRunWithApproval + 분류 단계 + 실패 재실행·원인 분석)이고,
// 외부 연동(GitHub·LLM·Slack)만 가짜다. 재시도 대기는 기다리지 않는 timing으로 바꾼다.
// 기다리기는 워커의 처리 완료(process가 끝난 시점)를 약속(Promise)으로 받는다. 고정 대기(sleep)는 쓰지 않는다.

/** 테스트용 재시도 정책: 대기 시간은 timing이 무시하므로 숫자는 의미가 없다 */
export const TEST_RETRY: RetryPolicy = { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 1, maxRetryAfterMs: 1 };
/** 재시도 사이를 기다리지 않는다 */
export const NO_WAIT_TIMING: RetryTiming = { sleep: () => Promise.resolve(), random: () => 0 };

export interface PipelineOptions {
  /** 경량 분류 LLM. 생략하면 기본 가짜(고성능 분석 불필요) */
  lightLlm?: LlmClient;
  /** 바뀐 파일(가짜 GitHub). 생략하면 src/math.ts */
  changedFiles?: readonly string[];
}

export interface ProcessedRun {
  runId: string;
  result: ProcessRunThroughTestsResult;
}

export interface Pipeline {
  pool: pg.Pool;
  server: TestServer;
  queue: BullRunQueue;
  github: FakeGithubClient;
  lightLlm: LlmClient;
  deepLlm: FakeLlmClient;
  rootCauseLlm: FakeLlmClient;
  notifier: FakeApprovalNotifier;
  /** 워커·서버가 남긴 오류 로그 (처리 실패, 큐 등록 실패 등) */
  errors: unknown[];
  /** 워커가 runId 작업을 한 번 처리할 때까지(이미 처리했으면 바로) 기다린다. nth: 몇 번째 처리인지(1부터) */
  processed: (runId: string, nth?: number) => Promise<ProcessRunThroughTestsResult>;
  close: () => Promise<void>;
}

export async function startPipeline(testDatabaseUrl: string, options: PipelineOptions = {}): Promise<Pipeline> {
  const pool = new pg.Pool({ connectionString: testDatabaseUrl, max: 10 });
  const queueName = uniqueQueueName();
  const queue = new BullRunQueue({ redisUrl: testRedisUrl(), queueName });
  await queue.waitUntilReady();
  const errors: unknown[] = [];
  const logError = (message: string, error?: unknown): void => {
    errors.push({ message, error });
  };

  const github = new FakeGithubClient(options.changedFiles);
  const lightLlm = options.lightLlm ?? new FakeLlmClient();
  const deepLlm = new FakeLlmClient(FAKE_DEEP_ANALYSIS_TEXT, FAKE_DEEP_LLM_MODEL);
  const rootCauseLlm = new FakeLlmClient(FAKE_ROOT_CAUSE_TEXT, FAKE_DEEP_LLM_MODEL);
  const notifier = new FakeApprovalNotifier();
  const classification: ClassificationStageDeps = {
    llm: lightLlm,
    deepAnalyzer: new LlmDeepAnalyzer({ pool, llm: deepLlm, retry: TEST_RETRY, timing: NO_WAIT_TIMING }),
    limits: { diffMaxBytes: 200 * 1024, dailyCallLimit: 1_000_000 },
    retry: TEST_RETRY,
    timing: NO_WAIT_TIMING,
  };

  const app = createApp({
    config: { webhookSecret: TEST_SECRET, webhookBodyLimit: "1mb", allowedGithubLogins: new Set([ALLOWED_LOGIN]) },
    pool,
    queue,
    log: logError,
  });
  const server = await startServer(app);

  // 처리 완료 기록과 기다리는 쪽 (runId별 처리 순서대로)
  const done = new Map<string, ProcessRunThroughTestsResult[]>();
  const waiters: { runId: string; nth: number; resolve: (result: ProcessRunThroughTestsResult) => void }[] = [];
  const record = (runId: string, result: ProcessRunThroughTestsResult): void => {
    const list = done.get(runId) ?? [];
    list.push(result);
    done.set(runId, list);
    for (const waiter of waiters.filter((w) => w.runId === runId && w.nth === list.length)) {
      waiters.splice(waiters.indexOf(waiter), 1);
      waiter.resolve(result);
    }
  };

  const worker: Worker = createRunWorker({
    redisUrl: testRedisUrl(),
    queueName,
    process: async (runId) => {
      const result = await processRunWithApproval(
        {
          pool,
          classifier: new FakeClassifier(),
          classification,
          github,
          testRunner: new NodeTestRunner({ repoDir: SAMPLE_REPO_DIR, timeoutMs: ROOMY_TIMEOUT_MS }),
          failureHandling: {
            rootCauseAnalyzer: new LlmRootCauseAnalyzer({
              pool,
              llm: rootCauseLlm,
              retry: TEST_RETRY,
              timing: NO_WAIT_TIMING,
            }),
            dailyCallLimit: 1_000_000,
          },
          queue,
          notifier,
          log: () => undefined,
        },
        runId,
      );
      record(runId, result);
      return result;
    },
    log: logError,
  });
  await worker.waitUntilReady();

  return {
    pool,
    server,
    queue,
    github,
    lightLlm,
    deepLlm,
    rootCauseLlm,
    notifier,
    errors,
    processed: (runId, nth = 1) => {
      const existing = done.get(runId)?.[nth - 1];
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise((resolve) => {
        waiters.push({ runId, nth, resolve });
      });
    },
    close: async () => {
      // 받는 쪽부터 닫는다: 서버 → 워커(처리 중 작업이 끝날 때까지) → 큐 → DB
      await server.close();
      await worker.close();
      await queue.queue.obliterate({ force: true });
      await queue.close();
      await pool.end();
    },
  };
}

/** 첫 호출을 release()까지 붙잡아 두는 LLM. called: 첫 호출이 들어온 시점에 풀린다 (E3: 처리 도중에 새 커밋) */
export class GatedLlmClient implements LlmClient {
  readonly model: string;
  readonly called: Promise<void>;
  private markCalled: () => void = () => undefined;
  private open: () => void = () => undefined;
  private readonly gate: Promise<void>;
  private gated = true;

  constructor(private readonly inner: LlmClient) {
    this.model = inner.model;
    this.called = new Promise((resolve) => {
      this.markCalled = resolve;
    });
    this.gate = new Promise((resolve) => {
      this.open = resolve;
    });
  }

  release(): void {
    this.open();
  }

  async complete(...args: Parameters<LlmClient["complete"]>): ReturnType<LlmClient["complete"]> {
    if (this.gated) {
      this.gated = false;
      this.markCalled();
      await this.gate;
    }
    return this.inner.complete(...args);
  }
}
