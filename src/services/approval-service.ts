import type pg from "pg";
import type { ApprovalNotifier } from "../approval-notifier.js";
import type { CommitState, GithubClient } from "../github.js";
import {
  findLatestDeepAnalysis,
  findLatestTestRun,
  findRuleDecisions,
  findTestFollowUp,
  insertRunAttempt,
} from "../repositories/attempt-repository.js";
import { findRunRef, findRunStatus, type FailureReason, type RunRef } from "../repositories/run-repository.js";
import type { RunStatus } from "../run-status.js";
import {
  buildApprovalMessage,
  type ApprovalMessageInput,
  type ApprovalRootCause,
  type ApprovalTestSummary,
} from "./approval-message.js";
import { decideRun, type ApprovalDecision } from "./run-status-service.js";
import { processRunThroughTests, type ProcessRunThroughTestsResult, type WorkerPipelineDeps } from "./run-pipeline.js";

// 승인 (spec 6절): 승인 요청 전송, 버튼·터미널 승인 처리, GitHub 커밋 상태 표시.
// 외부 호출(Slack·GitHub)은 전부 트랜잭션 밖에서, 상태를 바꾼 트랜잭션이 커밋된 뒤에 한다.
// 전송·표시 실패는 로그와 시도 기록에만 남기고 작업 상태는 바꾸지 않는다.

/** 커밋 상태 설명 (GitHub 상한 140자) */
export const COMMIT_DESCRIPTIONS = {
  started: "분석 중",
  awaitingApproval: "Slack 승인 대기",
  approved: "승인됨",
  rejected: "거절됨",
  failed: "시스템 실패",
} as const;

const FAILURE_REASON_LABELS: Readonly<Record<FailureReason, string>> = {
  timeout: "시간 초과",
  retry_exhausted: "재시도 상한 초과",
  llm_non_retryable: "LLM 오류",
};

export interface CommitStatusDeps {
  pool: pg.Pool;
  github: GithubClient;
  log: (message: string, error?: unknown) => void;
}

/**
 * head SHA에 커밋 상태 표시 + 시도 기록 1줄(commit_status). 던지지 않는다:
 * 표시·기록 실패는 로그만 남기고 작업 상태에 영향을 주지 않는다.
 */
export async function reportCommitStatus(
  deps: CommitStatusDeps,
  runId: string,
  state: CommitState,
  description: string,
  knownRef?: RunRef,
): Promise<boolean> {
  const startedAt = new Date();
  let ok = false;
  let errorMessage: string | null = null;
  try {
    const ref = knownRef ?? (await findRunRef(deps.pool, runId));
    if (ref === null) {
      deps.log(`run ${runId}: 작업이 없어서 커밋 상태 표시 안 함`);
      return false;
    }
    try {
      await deps.github.setCommitStatus(ref.repo, ref.headSha, state, description.slice(0, 140));
      ok = true;
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
      deps.log(`run ${runId}: 커밋 상태(${state}) 표시 실패: ${errorMessage}`);
    }
    const finishedAt = new Date();
    await insertRunAttempt(deps.pool, {
      runId,
      kind: "commit_status",
      startedAt,
      finishedAt,
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      result: ok ? "succeeded" : "failed",
      errorKind: ok ? null : "commit_status_failed",
      detail: { state, description, ...(errorMessage === null ? {} : { message: errorMessage.slice(0, 300) }) },
    });
  } catch (err) {
    deps.log(`run ${runId}: 커밋 상태 시도 기록 실패`, err);
  }
  return ok;
}

export function failedDescription(reason: FailureReason): string {
  return `${COMMIT_DESCRIPTIONS.failed}: ${FAILURE_REASON_LABELS[reason]}`;
}

// ── 승인 요청 메시지 ─────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

const DOCS_ONLY_REASON = "문서·lock 파일만 변경: 분석·테스트 생략";

/** 시도 기록에서 승인 메시지 재료를 모은다. 작업이 없으면 null */
export async function loadApprovalMessageInput(
  pool: pg.Pool,
  runId: string,
): Promise<ApprovalMessageInput | null> {
  const ref = await findRunRef(pool, runId);
  if (ref === null) return null;
  const [deepAnalysis, testRun, followUp, ruleDecisions] = await Promise.all([
    findLatestDeepAnalysis(pool, runId),
    findLatestTestRun(pool, runId),
    findTestFollowUp(pool, runId),
    findRuleDecisions(pool, runId),
  ]);

  let test: ApprovalTestSummary | null = null;
  if (testRun !== null) {
    const detail = isRecord(testRun.detail) ? testRun.detail : {};
    test = {
      result: testRun.result,
      mode: detail.mode === "all" || detail.mode === "selected" ? detail.mode : null,
      selectedTests: stringArray(detail.selectedTests),
      untestedFiles: stringArray(detail.untestedFiles),
      rerunResult: testRun.rerunResult,
    };
  }

  let followUpMarks: string[] = [];
  let rootCause: ApprovalRootCause | null = null;
  if (isRecord(followUp)) {
    followUpMarks = stringArray(followUp.marks);
    if (followUp.kind === "root_cause" && isRecord(followUp.rootCause)) {
      rootCause = {
        likelyCause: stringOr(followUp.rootCause.likelyCause, ""),
        relatedLines: stringArray(followUp.rootCause.relatedLines),
        recommendation: stringOr(followUp.rootCause.recommendation, ""),
      };
    }
  }

  const skipReasons: string[] = [];
  for (const row of ruleDecisions) {
    if (row.result === "docs_only") skipReasons.push(DOCS_ONLY_REASON);
    else if (row.result === "skipped" && isRecord(row.detail) && typeof row.detail.message === "string") {
      skipReasons.push(row.detail.message);
    }
  }

  return {
    runId,
    repo: ref.repo,
    prNumber: ref.prNumber,
    headSha: ref.headSha,
    deepAnalysis,
    test,
    followUpMarks,
    rootCause,
    skipReasons,
  };
}

export interface ApprovalRequestDeps extends CommitStatusDeps {
  notifier: ApprovalNotifier;
}

export type RequestApprovalResult = { sent: true; channel: string; ts: string } | { sent: false };

/**
 * 승인 대기가 된 작업(전이가 커밋된 뒤): 커밋 상태 pending "Slack 승인 대기" → 승인 요청 1회 전송.
 * 전송 실패는 로그 + 시도 기록(slack, failed)에 남기고 작업은 승인 대기 그대로 둔다. 던지지 않는다.
 */
export async function requestApproval(deps: ApprovalRequestDeps, runId: string): Promise<RequestApprovalResult> {
  const startedAt = new Date();
  try {
    const input = await loadApprovalMessageInput(deps.pool, runId);
    if (input === null) {
      deps.log(`run ${runId}: 작업이 없어서 승인 요청 안 함`);
      return { sent: false };
    }
    await reportCommitStatus(deps, runId, "pending", COMMIT_DESCRIPTIONS.awaitingApproval, input);

    const message = buildApprovalMessage(input);
    let sent: { channel: string; ts: string } | null = null;
    let errorMessage: string | null = null;
    try {
      sent = await deps.notifier.sendApprovalRequest(runId, message);
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
      deps.log(`run ${runId}: 승인 요청 전송 실패(작업은 승인 대기 그대로): ${errorMessage}`);
    }
    const finishedAt = new Date();
    await insertRunAttempt(deps.pool, {
      runId,
      kind: "slack",
      startedAt,
      finishedAt,
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      result: sent === null ? "failed" : "succeeded",
      errorKind: sent === null ? "send_failed" : null,
      detail: sent ?? { message: (errorMessage ?? "").slice(0, 300) },
    });
    return sent === null ? { sent: false } : { sent: true, ...sent };
  } catch (err) {
    deps.log(`run ${runId}: 승인 요청 준비·기록 실패(작업은 승인 대기 그대로)`, err);
    return { sent: false };
  }
}

// ── 버튼·터미널 승인 ─────────────────────────────────────────

/** 누가 결정했는지. 시도 기록·approved_by에 "slack:U…" / "terminal:<이름>"으로 남는다 */
export type ApprovalActor = { kind: "slack"; userId: string } | { kind: "terminal"; name: string };

export function actorLabel(actor: ApprovalActor): string {
  return actor.kind === "slack" ? `slack:${actor.userId}` : `terminal:${actor.name}`;
}

export interface DecideApprovalDeps extends CommitStatusDeps {
  /** 버튼을 누를 수 있는 Slack 사용자 ID. 터미널 승인은 확인하지 않는다(터미널 접근 자체가 권한) */
  allowedSlackUserIds: ReadonlySet<string>;
}

export type DecideApprovalResult =
  /** 허용 사용자가 아님: 상태 변경 없음 */
  | { outcome: "forbidden" }
  /** 작업 ID 형식이 아님 */
  | { outcome: "invalid_run_id" }
  /** 승인 대기가 아님(새 커밋으로 밀려남·이미 처리됨·없는 작업): 상태 변경 없음 */
  | { outcome: "not_awaiting"; status: RunStatus | null }
  | { outcome: "decided"; decision: ApprovalDecision; decidedBy: string; commitStatusShown: boolean };

export const NOT_AWAITING_MESSAGE = "새 커밋으로 무효가 되었거나 이미 처리된 요청입니다";
export const FORBIDDEN_MESSAGE = "승인·거절 권한이 없는 사용자입니다";

/**
 * 승인 대기 → 승인됨/거절됨 (spec 6절). 버튼과 터미널이 같은 경로를 쓴다.
 * 허용 사용자 확인 → 잠금 → 승인 대기 확인 → 변경 + 결정자·시각(한 트랜잭션) → 커밋 뒤 커밋 상태 success/failure.
 */
export async function decideApproval(
  deps: DecideApprovalDeps,
  request: { runId: string; decision: ApprovalDecision; actor: ApprovalActor },
): Promise<DecideApprovalResult> {
  const { runId, decision, actor } = request;
  if (actor.kind === "slack" && !deps.allowedSlackUserIds.has(actor.userId)) {
    deps.log(`run ${runId}: 허용되지 않은 Slack 사용자(${actor.userId})의 ${decision} 시도 거부`);
    return { outcome: "forbidden" };
  }
  if (!/^\d+$/.test(runId)) return { outcome: "invalid_run_id" };

  const decidedBy = actorLabel(actor);
  if (!(await decideRun(deps.pool, runId, decision, decidedBy))) {
    return { outcome: "not_awaiting", status: await findRunStatus(deps.pool, runId) };
  }
  deps.log(`run ${runId}: ${decision} by ${decidedBy}`);

  const state: CommitState = decision === "approved" ? "success" : "failure";
  const label = decision === "approved" ? COMMIT_DESCRIPTIONS.approved : COMMIT_DESCRIPTIONS.rejected;
  const commitStatusShown = await reportCommitStatus(deps, runId, state, `${label} by ${decidedBy}`);
  return { outcome: "decided", decision, decidedBy, commitStatusShown };
}

/** 결과를 사람이 읽을 문장으로 (Slack 응답·터미널 출력 공통) */
export function describeDecideResult(runId: string, result: DecideApprovalResult): string {
  switch (result.outcome) {
    case "forbidden":
      return FORBIDDEN_MESSAGE;
    case "invalid_run_id":
      return `잘못된 작업 ID: ${runId}`;
    case "not_awaiting":
      return `run ${runId}: ${NOT_AWAITING_MESSAGE} (현재 상태: ${result.status ?? "없는 작업"})`;
    case "decided":
      return `run ${runId}: ${result.decision === "approved" ? "승인됨" : "거절됨"} by ${result.decidedBy}`;
  }
}

// ── 워커 흐름에 붙이기 ─────────────────────────────────────────

/**
 * 워커가 부르는 흐름: processRunThroughTests + 커밋 상태 + 승인 요청.
 * 작업 시작 → pending "분석 중" / 승인 대기 도착 → pending "Slack 승인 대기" + 승인 요청 / 실패 → error.
 * 전부 전이가 커밋된 뒤, 트랜잭션 밖에서 한다.
 */
export async function processRunWithApproval(
  deps: WorkerPipelineDeps & { notifier: ApprovalNotifier },
  runId: string,
): Promise<ProcessRunThroughTestsResult> {
  const result = await processRunThroughTests(
    {
      ...deps,
      onStarted: async (id) => {
        await reportCommitStatus(deps, id, "pending", COMMIT_DESCRIPTIONS.started);
      },
    },
    runId,
  );
  if (result.outcome === "advanced" && result.status === "awaiting_approval") {
    await requestApproval(deps, runId);
  } else if (result.outcome === "failed") {
    await reportCommitStatus(deps, runId, "error", failedDescription(result.reason));
  }
  return result;
}
