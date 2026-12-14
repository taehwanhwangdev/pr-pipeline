import path from "node:path";
import type pg from "pg";
import type { GithubClient, PullRequestRef } from "../github.js";
import { LlmError, type LlmClient, type LlmResponse } from "../llm.js";
import { countLlmCallsToday, insertRunAttempt } from "../repositories/attempt-repository.js";
import type { DeepAnalyzer } from "./deep-analyzer.js";
import {
  buildLightClassificationRequest,
  parseLightClassification,
  type LightClassification,
} from "./light-classifier.js";
import { withLlmRetry, type RetryFailureReason, type RetryPolicy, type RetryTiming } from "./llm-retry.js";

// 분류 단계 (spec 4절): 규칙 → diff 크기 상한 → 하루 호출 수 상한 → 경량 모델.
// 이 모듈은 "다음에 어디로 갈지"만 정하고 시도 기록을 남긴다. 상태 전이는 run-pipeline.ts가 한다.
// LLM 호출은 트랜잭션·잠금 없이 한다(오래 걸리는 단계).

export interface ClassificationLimits {
  /** diff 크기 상한(바이트) [임시] */
  diffMaxBytes: number;
  /** 하루 LLM 호출 수 상한 [임시] */
  dailyCallLimit: number;
}

/** 워커 흐름(processRunThroughTests)이 분류 단계에 쓰는 의존성. pool·github·log는 워커 의존성에서 받는다 */
export interface ClassificationStageDeps {
  llm: LlmClient;
  deepAnalyzer: DeepAnalyzer;
  limits: ClassificationLimits;
  retry: RetryPolicy;
  /** 생략하면 실제 setTimeout·Math.random */
  timing?: RetryTiming;
}

export interface ClassifyRunDeps extends ClassificationStageDeps {
  pool: pg.Pool;
  github: GithubClient;
  log: (message: string) => void;
}

export type SkipReason = "diff_too_large" | "daily_limit";

export const SKIP_MESSAGES: Readonly<Record<SkipReason, string>> = {
  diff_too_large: "diff가 커서 분석 생략",
  daily_limit: "일일 호출 상한으로 분석 생략",
};

export type ClassificationReport =
  /** 규칙: 문서·lock 파일만 변경 → LLM 없이 승인 대기 */
  | { by: "rule"; result: "docs_only" }
  /** 분석 생략(LLM 0회) → 바뀐 파일의 테스트는 실행 → 승인 대기 */
  | { by: "skip"; skipReason: SkipReason; message: string }
  /** 경량 모델 판단 (추천일 뿐, 다음 상태 선택에만 쓴다) */
  | { by: "light_model"; needsDeepAnalysis: boolean; reason: string; attempts: number }
  /** 경량 모델 호출 실패 → 작업 실패 */
  | { by: "light_model_failed"; failureReason: RetryFailureReason; errorKind: LlmError["kind"]; attempts: number };

/** 경량 모델 실패(→ 작업 실패)는 부르는 쪽이 따로 처리한다 */
export function nextStatusAfter(
  report: Exclude<ClassificationReport, { by: "light_model_failed" }>,
): "awaiting_approval" | "testing" | "analyzing" {
  switch (report.by) {
    case "rule":
      return "awaiting_approval";
    case "skip":
      return "testing";
    case "light_model":
      return report.needsDeepAnalysis ? "analyzing" : "testing";
  }
}

export interface ClassifyRunResult {
  report: ClassificationReport;
  changedFiles: string[];
  /** 규칙에서 끝났으면 null(조회하지 않음) */
  diff: string | null;
}

const LOCK_FILES: ReadonlySet<string> = new Set(["package-lock.json", "yarn.lock", "pnpm-lock.yaml"]);

/** 바뀐 파일이 전부 문서(.md)·lock 파일이면 true. 바뀐 파일이 없으면 false(규칙으로 판단하지 않음) */
export function isDocsOrLockOnly(changedFiles: readonly string[]): boolean {
  return (
    changedFiles.length > 0 &&
    changedFiles.every((file) => file.toLowerCase().endsWith(".md") || LOCK_FILES.has(path.posix.basename(file)))
  );
}

/** 작업 하나를 분류한다. GitHub 조회 오류 등 LlmError가 아닌 오류는 위로 던진다 */
export async function classifyRun(deps: ClassifyRunDeps, runId: string, ref: PullRequestRef): Promise<ClassifyRunResult> {
  const changedFiles = await deps.github.listChangedFiles(ref);

  // 1. 규칙
  if (isDocsOrLockOnly(changedFiles)) {
    await recordRuleAttempt(deps.pool, runId, "docs_only", { changedFiles });
    deps.log(`run ${runId}: 문서·lock 파일만 변경 → LLM 없이 승인 대기`);
    return { report: { by: "rule", result: "docs_only" }, changedFiles, diff: null };
  }

  // 2. diff 크기 상한
  const diff = await deps.github.getPullRequestDiff(ref.repo, ref.prNumber);
  const diffBytes = Buffer.byteLength(diff, "utf8");
  if (diffBytes > deps.limits.diffMaxBytes) {
    return skip(deps, runId, "diff_too_large", { diffBytes, limit: deps.limits.diffMaxBytes }, changedFiles, diff);
  }

  // 3. 하루 호출 수 상한 (DB now() 기준 오늘의 시도 기록)
  const callsToday = await countLlmCallsToday(deps.pool);
  if (callsToday >= deps.limits.dailyCallLimit) {
    return skip(deps, runId, "daily_limit", { callsToday, limit: deps.limits.dailyCallLimit }, changedFiles, diff);
  }

  // 4. 경량 모델 (재시도 포함, 시도마다 기록 1줄)
  const request = buildLightClassificationRequest(changedFiles, diff);
  const outcome = await withLlmRetry(
    async (attemptNumber) => {
      const startedAt = new Date();
      const base = { runId, startedAt, attemptNumber };
      let response: LlmResponse;
      try {
        response = await deps.llm.complete(request);
      } catch (err) {
        if (err instanceof LlmError) await recordLightAttempt(deps.pool, { ...base, model: deps.llm.model, error: err });
        throw err;
      }
      const tokens = { inputTokens: response.inputTokens, outputTokens: response.outputTokens };
      let parsed: LightClassification;
      try {
        parsed = parseLightClassification(response.text);
      } catch (err) {
        // 호출은 됐으므로 토큰도 기록한다
        if (err instanceof LlmError) {
          await recordLightAttempt(deps.pool, { ...base, model: response.model, tokens, error: err });
        }
        throw err;
      }
      await recordLightAttempt(deps.pool, { ...base, model: response.model, tokens, parsed });
      return parsed;
    },
    deps.retry,
    deps.timing,
  );

  if (!outcome.ok) {
    deps.log(
      `run ${runId}: 경량 분류 실패 (${outcome.reason}, ${outcome.error.kind}, 시도 ${String(outcome.attempts)}번): ${outcome.error.message}`,
    );
    return {
      report: {
        by: "light_model_failed",
        failureReason: outcome.reason,
        errorKind: outcome.error.kind,
        attempts: outcome.attempts,
      },
      changedFiles,
      diff,
    };
  }
  deps.log(`run ${runId}: 경량 분류 needsDeepAnalysis=${String(outcome.value.needsDeepAnalysis)}`);
  return { report: { by: "light_model", ...outcome.value, attempts: outcome.attempts }, changedFiles, diff };
}

async function skip(
  deps: ClassifyRunDeps,
  runId: string,
  skipReason: SkipReason,
  numbers: Record<string, number>,
  changedFiles: string[],
  diff: string,
): Promise<ClassifyRunResult> {
  const message = SKIP_MESSAGES[skipReason];
  await recordRuleAttempt(deps.pool, runId, "skipped", { skipReason, message, ...numbers });
  deps.log(`run ${runId}: ${message} → 바뀐 파일의 테스트만 실행`);
  return { report: { by: "skip", skipReason, message }, changedFiles, diff };
}

/**
 * 고성능 분석 직전의 하루 호출 수 상한 확인 (spec 4절: 상한에 닿으면 실패시키지 않고 분석 생략과 같은 방식).
 * 경량 분류가 오늘의 마지막 호출이었으면 고성능 분석을 건너뛰고 바뀐 파일의 테스트만 실행한다.
 * 닿았으면 rule_classify 1줄(stage: deep_analyze)을 남기고 표시용 메시지를 돌려준다. 아니면 null
 */
export async function deepAnalysisSkipForDailyLimit(
  deps: Pick<ClassifyRunDeps, "pool" | "limits" | "log">,
  runId: string,
): Promise<{ by: "skip"; skipReason: "daily_limit"; message: string } | null> {
  const callsToday = await countLlmCallsToday(deps.pool);
  if (callsToday < deps.limits.dailyCallLimit) return null;
  const skipReason = "daily_limit";
  const message = SKIP_MESSAGES[skipReason];
  await recordRuleAttempt(deps.pool, runId, "skipped", {
    stage: "deep_analyze",
    skipReason,
    message,
    callsToday,
    limit: deps.limits.dailyCallLimit,
  });
  deps.log(`run ${runId}: 고성능 분석 전 ${message} → 바뀐 파일의 테스트만 실행`);
  return { by: "skip", skipReason, message };
}

/** 규칙·상한으로 끝난 판단 1줄 (kind = rule_classify). LLM 호출이 아니므로 하루 호출 수에 세지 않는다 */
async function recordRuleAttempt(pool: pg.Pool, runId: string, result: string, detail: unknown): Promise<void> {
  const now = new Date();
  await insertRunAttempt(pool, {
    runId,
    kind: "rule_classify",
    startedAt: now,
    finishedAt: now,
    durationMs: 0,
    result,
    detail,
  });
}

/** 경량 분류 시도 1줄 (kind = light_classify). 성공이면 parsed, 실패면 error */
async function recordLightAttempt(
  pool: pg.Pool,
  attempt: {
    runId: string;
    startedAt: Date;
    attemptNumber: number;
    model: string;
    tokens?: { inputTokens: number | null; outputTokens: number | null };
    parsed?: LightClassification;
    error?: LlmError;
  },
): Promise<void> {
  const finishedAt = new Date();
  const { error } = attempt;
  await insertRunAttempt(pool, {
    runId: attempt.runId,
    kind: "light_classify",
    model: attempt.model,
    startedAt: attempt.startedAt,
    finishedAt,
    durationMs: finishedAt.getTime() - attempt.startedAt.getTime(),
    inputTokens: attempt.tokens?.inputTokens ?? null,
    outputTokens: attempt.tokens?.outputTokens ?? null,
    result: error === undefined ? "succeeded" : "failed",
    errorKind: error?.kind ?? null,
    // 오류 메시지는 실제 구현이 키를 가린 뒤 만든 것이다
    detail:
      error === undefined
        ? { attempt: attempt.attemptNumber, ...attempt.parsed }
        : { attempt: attempt.attemptNumber, status: error.status, code: error.code, message: error.message.slice(0, 300) },
  });
}
