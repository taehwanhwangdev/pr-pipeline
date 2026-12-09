import type pg from "pg";
import type { RunStatus } from "../run-status.js";
import type { Classification, Classifier } from "./classifier.js";
import { transitionRun } from "./run-status-service.js";
import { runTestStage, type TestStageDeps, type TestStageResult } from "./test-stage.js";

// 작업 하나를 처음부터 끝까지 진행하는 흐름 (spec 3절).
// processRun: 대기 → 분류 → (테스트 중 | 고성능 분석 | 승인 대기)
// processRunThroughTests: processRun이 테스트 중에서 멈추면 테스트 단계(test-stage.ts)까지 이어서 진행
// 실제 분류(LLM)는 U6, 고성능 분석은 U7, 실패 재실행·원인 분석은 U8 후반에서 이어 붙인다.

export interface RunPipelineDeps {
  pool: pg.Pool;
  classifier: Classifier;
  log: (message: string) => void;
}

export type ProcessRunResult =
  /** 대기가 아니어서 손 뗌(처리 중·끝 상태·없는 작업) */
  | { outcome: "skipped" }
  /** 처리 도중 다른 쪽(밀려남 등)이 상태를 바꿔서 손 뗌 */
  | { outcome: "abandoned"; at: RunStatus }
  /** 이번 단위에서 갈 수 있는 곳까지 진행함 */
  | { outcome: "advanced"; status: RunStatus };

const NEXT_AFTER_CLASSIFICATION: Readonly<Record<Classification, RunStatus>> = {
  docs_only: "awaiting_approval",
  deep_analysis_needed: "analyzing",
  deep_analysis_not_needed: "testing",
};

export async function processRun(deps: RunPipelineDeps, runId: string): Promise<ProcessRunResult> {
  // 큐에서 받은 작업을 바로 믿지 않는다. 대기일 때만 진행한다.
  if (!(await transitionRun(deps.pool, runId, "queued", "classifying"))) {
    deps.log(`run ${runId}: 대기 상태가 아니어서 손 뗌 (처리 중이거나 끝났거나 없는 작업)`);
    return { outcome: "skipped" };
  }

  // 오래 걸리는 단계: 트랜잭션·잠금 없이 실행한다. 그 사이 밀려날 수 있고, 다음 전이에서 걸러진다.
  // 여기서 던진 오류는 워커까지 올라가고 작업은 분류 중으로 남는다. 재조정 작업(U4)이 시간 초과로 실패 처리한다.
  const classification = await deps.classifier.classify(runId);
  const next = NEXT_AFTER_CLASSIFICATION[classification];

  if (!(await transitionRun(deps.pool, runId, "classifying", next))) {
    deps.log(`run ${runId}: 분류 중에 상태가 바뀌어서(밀려남 등) 손 뗌`);
    return { outcome: "abandoned", at: "classifying" };
  }
  return { outcome: "advanced", status: next };
}

export type ProcessRunThroughTestsResult = ProcessRunResult | (TestStageResult & { stage: "test" });

/**
 * 워커가 부르는 흐름: 분류 단계를 진행하고, 테스트 중까지 왔으면 이어서 테스트 단계를 진행한다.
 * 테스트 단계 결과에는 stage: "test"를 붙인다(실패·시간 초과도 승인 대기로 가고 test.result에 표시).
 */
export async function processRunThroughTests(
  deps: RunPipelineDeps & TestStageDeps,
  runId: string,
): Promise<ProcessRunThroughTestsResult> {
  const classified = await processRun(deps, runId);
  if (classified.outcome !== "advanced" || classified.status !== "testing") return classified;
  return { ...(await runTestStage(deps, runId)), stage: "test" };
}
