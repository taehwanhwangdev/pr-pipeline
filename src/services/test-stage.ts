import type pg from "pg";
import type { GithubClient, PullRequestRef } from "../github.js";
import { countLlmCallsToday, insertRunAttempt } from "../repositories/attempt-repository.js";
import { findRunRef, type FailureReason } from "../repositories/run-repository.js";
import type { TestRunOutcome, TestRunResult, TestRunTarget, TestRunner } from "../test-runner.js";
import { RootCauseFailedError, type RootCause, type RootCauseAnalyzer, type RootCauseTrigger } from "./root-cause-analyzer.js";
import { enterRootCauseAnalysis, failRun, MAX_REANALYSIS, transitionRun } from "./run-status-service.js";
import {
  flakyFollowUp,
  rootCauseFollowUp,
  rootCauseSkippedFollowUp,
  type RootCauseSkipReason,
  type TestFollowUp,
} from "./test-follow-up.js";
import { selectTests, type TestSelection } from "./test-selection.js";
import type { TestWorkspace, TestWorkspaceProvider } from "./test-workspace.js";

// 테스트 단계 (spec 5절 선정·실행·실패 시 원인 분류). 테스트 중 → 승인 대기 (원인 분석이면 고성능 분석 중을 거침).
// 테스트 실패는 작업 실패가 아니다: 결과는 승인 판단의 재료로 표시하고 승인 대기로 간다.
// 작업 "실패"는 처리 자체가 안 된 경우(원인 분석 LLM 호출 실패 등)에만 쓴다.
//
// 실패 시 원인 분류 (failureHandling 의존성이 있을 때. 워커는 항상 넘긴다):
//   실패 → 실패한 테스트 파일만 1회 재실행 → 통과: "불안정 테스트 의심"
//                                          → 또 실패: 원인 분석 1회(재분석 횟수 +1) → "거절 권고"
//   시간 초과 → 재실행 없이 원인 분석 1회 → "테스트 시간 초과"
//   원인 분석 전: 하루 LLM 호출 상한 → 분석 없이 표시만 / 재분석 횟수가 이미 상한 → "재분석 상한"
// failureHandling이 없으면 재실행·원인 분석 없이 결과만 표시한다(이 경로를 기대하는 커밋된 테스트가 있다).

export interface FailureHandlingDeps {
  rootCauseAnalyzer: RootCauseAnalyzer;
  /** 하루 LLM 호출 수 상한 [임시] (분류 단계와 같은 값) */
  dailyCallLimit: number;
  /** 재분석 상한. 생략하면 MAX_REANALYSIS(1) */
  maxReanalysis?: number;
}

export interface TestStageDeps {
  pool: pg.Pool;
  github: GithubClient;
  /** 가짜 모드의 고정 러너(샘플 저장소). workspace가 있으면 쓰지 않는다 */
  testRunner: TestRunner;
  log: (message: string) => void;
  /** 실제 모드: 작업마다 받은 소스 폴더에서 실행(test-workspace.ts). 없으면 testRunner */
  workspace?: TestWorkspaceProvider;
  /** 실패 재실행·원인 분석. 없으면 결과만 표시 */
  failureHandling?: FailureHandlingDeps;
}

/** 시도 기록 detail (kind = test_run) */
export interface TestRunAttemptDetail {
  mode: TestSelection["mode"];
  selectedTests: string[];
  untestedFiles: string[];
  /** 선정에 넘긴 영향 파일(고성능 분석, 걸러진 것). 고성능 분석을 건너뛰었으면 빈 배열 */
  impactedFiles: string[];
  exitCode: number | null;
  signal: string | null;
  outputTail: string;
  /** 실패한 테스트 파일(알아낸 경우) */
  failedTestFiles: string[];
}

/** 시도 기록 detail (kind = test_rerun) */
export interface TestRerunAttemptDetail {
  target: TestRunTarget;
  exitCode: number | null;
  signal: string | null;
  outputTail: string;
  failedTestFiles: string[];
  /** 재실행 통과면 불안정 의심 표시 */
  followUp?: TestFollowUp;
}

export interface TestRerunReport {
  result: TestRunResult;
  target: TestRunTarget;
  attemptId: string;
}

export interface TestStageReport {
  /** 처음 실행 결과 */
  result: TestRunResult;
  selection: TestSelection;
  attemptId: string;
  /** 실패한 테스트만 다시 돌린 결과. 재실행하지 않았으면 null */
  rerun: TestRerunReport | null;
  /** 실패 후속 처리 결과와 표시. 처음에 통과했거나 후속 처리를 하지 않았으면(failureHandling 없음) null */
  followUp: TestFollowUp | null;
}

export type TestStageResult =
  /** 작업이 없음 */
  | { outcome: "skipped" }
  /** 처리하는 동안 다른 쪽(밀려남 등)이 상태를 바꿔서 손 뗌. 시도 기록은 남는다 */
  | { outcome: "abandoned"; at: "testing" | "analyzing"; test: TestStageReport }
  | { outcome: "advanced"; status: "awaiting_approval"; test: TestStageReport }
  /** 원인 분석 LLM 호출 실패 → 작업 실패 */
  | { outcome: "failed"; reason: FailureReason; test: TestStageReport };

export interface TestStageOptions {
  /** 고성능 분석이 짚은 영향 파일(filterImpactedFiles로 거른 것). 없으면 바뀐 파일만 본다 */
  impactedFiles?: readonly string[];
}

/**
 * 테스트 중인 작업 하나: 바뀐 파일 조회 → (소스 폴더 준비) → 선정 → 실행 → 시도 기록 → (실패 후속 처리) → 승인 대기.
 * 조회·실행·LLM 호출은 트랜잭션 밖에서 한다(잠금을 잡은 채 오래 기다리지 않음). 상태는 전이할 때마다 다시 확인한다:
 * 그 사이 밀려났으면 전이가 false가 되고 손 뗀다.
 * 오류(GitHub 조회·소스 받기 실패, 저장소 밖 경로 등)는 위로 던진다. 작업은 처리 중 상태로 남고 재조정 작업(U4)이 처리한다.
 * 받은 소스 폴더는 테스트가 끝나면(실패·예외여도) 원인 분석 전에 지운다.
 */
export async function runTestStage(
  deps: TestStageDeps,
  runId: string,
  options: TestStageOptions = {},
): Promise<TestStageResult> {
  const ref = await findRunRef(deps.pool, runId);
  if (ref === null) {
    deps.log(`run ${runId}: 작업이 없어서 테스트 단계 손 뗌`);
    return { outcome: "skipped" };
  }

  const changedFiles = await deps.github.listChangedFiles(ref);
  const workspace: TestWorkspace =
    deps.workspace === undefined
      ? { runner: deps.testRunner, dispose: () => Promise.resolve() }
      : await deps.workspace(ref);
  let runs: TestRuns;
  try {
    runs = await runTests(deps, runId, workspace.runner, changedFiles, [...(options.impactedFiles ?? [])]);
  } finally {
    await workspace.dispose();
  }

  const { test, last } = runs;
  const handling = deps.failureHandling;
  if (handling === undefined || test.result === "passed" || test.rerun?.result === "passed") {
    return toAwaitingApproval(deps, runId, test);
  }
  const trigger: RootCauseTrigger = last.result === "timed_out" ? "timed_out" : "failed";
  return analyzeRootCause(deps, handling, runId, ref, test, last, trigger);
}

interface TestRuns {
  test: TestStageReport;
  /** 마지막 실행(재실행했으면 재실행) 결과. 원인 분석 입력 */
  last: TestRunOutcome;
}

/** 선정 → 실행 → 기록, 실패(시간 초과 제외)면 실패한 파일만 1회 재실행 → 기록 */
async function runTests(
  deps: TestStageDeps,
  runId: string,
  runner: TestRunner,
  changedFiles: readonly string[],
  impactedFiles: string[],
): Promise<TestRuns> {
  // 저장소에 실제로 있는지는 테스트를 실행할 소스 폴더(runner) 기준으로 확인한다
  const selection = selectTests(changedFiles, (file) => runner.hasFile(file), impactedFiles);
  const target: TestRunTarget =
    selection.mode === "all" ? { mode: "all" } : { mode: "selected", testFiles: selection.testFiles };
  const outcome = await runner.run(target);

  // 밀려났더라도 실행한 사실은 기록한다(비용·지연 측정). 전이 전에 저장한다
  const detail: TestRunAttemptDetail = {
    mode: selection.mode,
    selectedTests: selection.testFiles,
    untestedFiles: selection.untestedFiles,
    impactedFiles,
    ...outputDetail(outcome),
  };
  const attemptId = await insertRunAttempt(deps.pool, {
    runId,
    kind: "test_run",
    startedAt: outcome.startedAt,
    finishedAt: outcome.finishedAt,
    durationMs: outcome.durationMs,
    result: outcome.result,
    errorKind: outcome.result === "timed_out" ? "timeout" : null,
    detail,
  });
  const test: TestStageReport = { result: outcome.result, selection, attemptId, rerun: null, followUp: null };
  deps.log(
    `run ${runId}: 테스트 ${outcome.result} (${selection.mode}, ${String(outcome.durationMs)}ms` +
      (selection.untestedFiles.length > 0 ? `, 테스트 없는 파일 ${String(selection.untestedFiles.length)}개)` : ")"),
  );

  // 재실행은 실패일 때만 1회. 시간 초과는 다시 돌려도 오래 걸리므로 건너뛴다
  if (deps.failureHandling === undefined || outcome.result !== "failed") return { test, last: outcome };

  const failed = outcome.failedTestFiles ?? [];
  // 실패한 파일을 알아내지 못했으면 같은 대상을 다시 돌린다
  const rerunTarget: TestRunTarget = failed.length > 0 ? { mode: "selected", testFiles: failed } : target;
  const rerun = await runner.run(rerunTarget);
  const rerunDetail: TestRerunAttemptDetail = {
    target: rerunTarget,
    ...outputDetail(rerun),
    ...(rerun.result === "passed" ? { followUp: flakyFollowUp() } : {}),
  };
  const rerunAttemptId = await insertRunAttempt(deps.pool, {
    runId,
    kind: "test_rerun",
    startedAt: rerun.startedAt,
    finishedAt: rerun.finishedAt,
    durationMs: rerun.durationMs,
    result: rerun.result,
    errorKind: rerun.result === "timed_out" ? "timeout" : null,
    detail: rerunDetail,
  });
  test.rerun = { result: rerun.result, target: rerunTarget, attemptId: rerunAttemptId };
  if (rerun.result === "passed") test.followUp = flakyFollowUp();
  deps.log(`run ${runId}: 실패한 테스트 재실행 ${rerun.result} (${String(rerun.durationMs)}ms)`);
  return { test, last: rerun };
}

function outputDetail(outcome: TestRunOutcome): {
  exitCode: number | null;
  signal: string | null;
  outputTail: string;
  failedTestFiles: string[];
} {
  return {
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    outputTail: outcome.outputTail,
    failedTestFiles: outcome.failedTestFiles ?? [],
  };
}

async function toAwaitingApproval(deps: TestStageDeps, runId: string, test: TestStageReport): Promise<TestStageResult> {
  if (!(await transitionRun(deps.pool, runId, "testing", "awaiting_approval"))) {
    deps.log(`run ${runId}: 테스트 중에 상태가 바뀌어서(밀려남 등) 손 뗌`);
    return { outcome: "abandoned", at: "testing", test };
  }
  return { outcome: "advanced", status: "awaiting_approval", test };
}

/**
 * 원인 분석 1회 (spec 5절 3번, 시간 초과 포함).
 * 하루 호출 상한 → 분석 없이 표시 / 재분석 상한 → 분석 없이 "재분석 상한" / 아니면 테스트 중 → 고성능 분석 중
 * (재분석 횟수 +1, 한 트랜잭션) → 원인 분석 → 승인 대기. LLM 호출 실패 → 작업 실패.
 */
async function analyzeRootCause(
  deps: TestStageDeps,
  handling: FailureHandlingDeps,
  runId: string,
  ref: PullRequestRef,
  test: TestStageReport,
  last: TestRunOutcome,
  trigger: RootCauseTrigger,
): Promise<TestStageResult> {
  const callsToday = await countLlmCallsToday(deps.pool);
  if (callsToday >= handling.dailyCallLimit) {
    return skipRootCause(deps, runId, test, trigger, "daily_limit", { callsToday, limit: handling.dailyCallLimit });
  }

  // 분석 중 상태로 들어간 뒤 GitHub 조회가 실패해 멈추지 않도록, diff는 전이 전에 받는다
  const diff = await deps.github.getPullRequestDiff(ref.repo, ref.prNumber);

  const maxReanalysis = handling.maxReanalysis ?? MAX_REANALYSIS;
  const entered = await enterRootCauseAnalysis(deps.pool, runId, maxReanalysis);
  if (entered === "abandoned") {
    deps.log(`run ${runId}: 테스트 중에 상태가 바뀌어서(밀려남 등) 손 뗌`);
    return { outcome: "abandoned", at: "testing", test };
  }
  if (entered === "limit_reached") {
    return skipRootCause(deps, runId, test, trigger, "reanalysis_limit", { limit: maxReanalysis });
  }

  let rootCause: RootCause;
  try {
    rootCause = await handling.rootCauseAnalyzer.analyze({
      runId,
      diff,
      failureLog: last.outputTail,
      trigger,
      failedTestFiles: last.failedTestFiles ?? [],
    });
  } catch (err) {
    if (!(err instanceof RootCauseFailedError)) throw err;
    deps.log(`run ${runId}: ${err.message}`);
    if (!(await failRun(deps.pool, runId, "analyzing", err.reason))) {
      deps.log(`run ${runId}: 고성능 분석 중에 상태가 바뀌어서(밀려남 등) 실패 처리 안 함`);
      return { outcome: "abandoned", at: "analyzing", test };
    }
    return { outcome: "failed", reason: err.reason, test };
  }

  test.followUp = rootCauseFollowUp(trigger, rootCause);
  deps.log(`run ${runId}: 원인 분석 완료 → 승인 대기(거절 권고)`);
  if (!(await transitionRun(deps.pool, runId, "analyzing", "awaiting_approval"))) {
    deps.log(`run ${runId}: 고성능 분석 중에 상태가 바뀌어서(밀려남 등) 손 뗌`);
    return { outcome: "abandoned", at: "analyzing", test };
  }
  return { outcome: "advanced", status: "awaiting_approval", test };
}

/** 원인 분석 없이 승인 대기. 판단 1줄(rule_classify, stage: root_cause)에 표시를 남긴다(LLM 호출 수에 세지 않음) */
async function skipRootCause(
  deps: TestStageDeps,
  runId: string,
  test: TestStageReport,
  trigger: RootCauseTrigger,
  skipReason: RootCauseSkipReason,
  numbers: Record<string, number>,
): Promise<TestStageResult> {
  const followUp = rootCauseSkippedFollowUp(trigger, skipReason);
  test.followUp = followUp;
  const now = new Date();
  await insertRunAttempt(deps.pool, {
    runId,
    kind: "rule_classify",
    startedAt: now,
    finishedAt: now,
    durationMs: 0,
    result: "skipped",
    detail: { stage: "root_cause", skipReason, ...numbers, followUp },
  });
  deps.log(`run ${runId}: 원인 분석 생략 (${followUp.marks.join(", ")}) → 승인 대기`);
  return toAwaitingApproval(deps, runId, test);
}
