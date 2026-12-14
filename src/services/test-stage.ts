import type pg from "pg";
import type { GithubClient } from "../github.js";
import { insertRunAttempt } from "../repositories/attempt-repository.js";
import { findRunRef } from "../repositories/run-repository.js";
import type { TestRunOutcome, TestRunResult, TestRunner } from "../test-runner.js";
import { selectTests, type TestSelection } from "./test-selection.js";
import { transitionRun } from "./run-status-service.js";

// 테스트 단계 최소판 (spec 5절 선정·실행). 테스트 중 → 승인 대기.
// 실패 재실행(T3)·원인 분석(T4)은 아직 없다(영향 파일 선정은 U7). 그래서 오늘은 실패·시간 초과도
// 승인 대기로 보내고 결과(시도 기록·반환값)에 표시한다. 테스트 결과는 승인 판단의 재료이지
// 파이프라인 실패가 아니기 때문이다(작업 "실패" 상태는 처리 자체가 안 된 경우용).

export interface TestStageDeps {
  pool: pg.Pool;
  github: GithubClient;
  testRunner: TestRunner;
  log: (message: string) => void;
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
}

export interface TestStageReport {
  result: TestRunResult;
  selection: TestSelection;
  attemptId: string;
}

export type TestStageResult =
  /** 작업이 없음 */
  | { outcome: "skipped" }
  /** 테스트하는 동안 다른 쪽(밀려남 등)이 상태를 바꿔서 손 뗌. 시도 기록은 남는다 */
  | { outcome: "abandoned"; at: "testing"; test: TestStageReport }
  | { outcome: "advanced"; status: "awaiting_approval"; test: TestStageReport };

/**
 * 테스트 중인 작업 하나: 바뀐 파일 조회 → 선정 → 실행 → 시도 기록 → 테스트 중 → 승인 대기.
 * 조회·실행은 트랜잭션 밖에서 한다(잠금을 잡은 채 오래 기다리지 않음). 상태를 실제로 확인하는 곳은
 * 마지막 전이 하나다: 그 사이 밀려났으면 전이가 false가 되고 손 뗀다.
 * 오류(GitHub 조회 실패, 저장소 밖 경로 등)는 위로 던진다. 작업은 테스트 중으로 남고 재조정 작업(U4)이 처리한다.
 */
export interface TestStageOptions {
  /** 고성능 분석이 짚은 영향 파일(filterImpactedFiles로 거른 것). 없으면 바뀐 파일만 본다 */
  impactedFiles?: readonly string[];
}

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
  const impactedFiles = [...(options.impactedFiles ?? [])];
  // 저장소에 실제로 있는지는 테스트를 실행할 소스 폴더(testRunner) 기준으로 확인한다
  const selection = selectTests(changedFiles, (file) => deps.testRunner.hasFile(file), impactedFiles);
  const outcome = await deps.testRunner.run(
    selection.mode === "all" ? { mode: "all" } : { mode: "selected", testFiles: selection.testFiles },
  );

  // 밀려났더라도 실행한 사실은 기록한다(비용·지연 측정). 전이 전에 저장한다
  const attemptId = await insertRunAttempt(deps.pool, {
    runId,
    kind: "test_run",
    startedAt: outcome.startedAt,
    finishedAt: outcome.finishedAt,
    durationMs: outcome.durationMs,
    result: outcome.result,
    errorKind: outcome.result === "timed_out" ? "timeout" : null,
    detail: attemptDetail(selection, outcome, impactedFiles),
  });
  const test: TestStageReport = { result: outcome.result, selection, attemptId };
  deps.log(
    `run ${runId}: 테스트 ${outcome.result} (${selection.mode}, ${String(outcome.durationMs)}ms` +
      (selection.untestedFiles.length > 0 ? `, 테스트 없는 파일 ${String(selection.untestedFiles.length)}개)` : ")"),
  );

  if (!(await transitionRun(deps.pool, runId, "testing", "awaiting_approval"))) {
    deps.log(`run ${runId}: 테스트 중에 상태가 바뀌어서(밀려남 등) 손 뗌`);
    return { outcome: "abandoned", at: "testing", test };
  }
  return { outcome: "advanced", status: "awaiting_approval", test };
}

function attemptDetail(
  selection: TestSelection,
  outcome: TestRunOutcome,
  impactedFiles: string[],
): TestRunAttemptDetail {
  return {
    mode: selection.mode,
    selectedTests: selection.testFiles,
    untestedFiles: selection.untestedFiles,
    impactedFiles,
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    outputTail: outcome.outputTail,
  };
}
