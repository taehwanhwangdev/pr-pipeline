import type pg from "pg";
import type { RunQueue } from "../queue.js";
import { findRunRef, findRunStatus, type FailureReason } from "../repositories/run-repository.js";
import type { RunStatus } from "../run-status.js";
import {
  classifyRun,
  deepAnalysisSkipForDailyLimit,
  nextStatusAfter,
  type ClassificationReport,
  type ClassificationStageDeps,
} from "./classification-stage.js";
import type { Classification, Classifier } from "./classifier.js";
import { DeepAnalysisFailedError, type DeepAnalysis } from "./deep-analyzer.js";
import { checkPullRequestHead } from "./head-check.js";
import { failRun, transitionRun } from "./run-status-service.js";
import { runTestStage, type TestStageDeps, type TestStageResult } from "./test-stage.js";

// 작업 하나를 처음부터 끝까지 진행하는 흐름 (spec 3절).
// processRun: 대기 → 분류 → (테스트 중 | 고성능 분석 | 승인 대기)
// processRunThroughTests: processRun이 테스트 중에서 멈추면 테스트 단계(test-stage.ts)까지 이어서 진행
// processRunThroughTests에 분류 단계 의존성(classification)이 있으면 processRun 대신 U6 분류(규칙 + 경량 모델,
// classification-stage.ts)와 고성능 분석(U7, deep-analyzer.ts)으로 진행한다. 실패 재실행·원인 분석은 U8 후반에서 이어 붙인다.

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

/** U6 분류 단계를 거친 결과에 붙는 정보 */
export interface ClassificationInfo {
  classification: ClassificationReport;
  /** 고성능 분석 중을 거쳐 분석했으면 그 결과(영향 파일은 걸러진 것), 아니면 null */
  deepAnalysis: DeepAnalysis | null;
  /** 고성능 분석 직전 하루 호출 상한에 닿아 분석을 건너뛰었으면 그 표시. 그 밖에는 키가 없다 */
  deepAnalysisSkipped?: { by: "skip"; skipReason: "daily_limit"; message: string };
}

export type ClassifiedRunResult = (
  | ProcessRunResult
  | (TestStageResult & { stage: "test" })
  /** LLM 호출 실패로 작업을 실패 처리함 */
  | { outcome: "failed"; reason: FailureReason }
) &
  ClassificationInfo;

export type ProcessRunThroughTestsResult =
  | ProcessRunResult
  | (TestStageResult & { stage: "test" })
  /** PR의 실제 head가 작업의 SHA와 달라서 손 뗌. newRunId: 진짜 head로 새로 만든 작업(없으면 null) */
  | { outcome: "stale_head"; headSha: string; newRunId: string | null; enqueued: boolean }
  | ClassifiedRunResult;

export interface WorkerPipelineDeps extends RunPipelineDeps, TestStageDeps {
  /**
   * head 확인에서 새 작업을 만들었을 때 등록할 큐. 워커(main.ts)는 항상 넘긴다.
   * 선택 항목인 이유: 이 함수를 큐 없이 부르는 커밋된 테스트가 있다. 없으면 새 작업은 대기로 남고 재조정 작업이 등록한다.
   */
  queue?: RunQueue;
  /**
   * U6 분류 단계(규칙 + 경량 모델) 의존성. 워커(main.ts)는 항상 넘긴다.
   * 선택 항목인 이유: classifier(가짜 분류)만 넘겨 processRun 경로를 기대하는 커밋된 테스트가 있다.
   * 없으면 이전처럼 processRun(classifier)으로 분류한다.
   */
  classification?: ClassificationStageDeps;
  /**
   * 대기 → 분류 중 전이가 성공한 직후(작업 시작) 부른다. U9: 커밋 상태 pending "분석 중".
   * 던지지 않아야 한다(표시 실패는 상태에 영향 없음). 분류 단계 경로(classification)에서만 부른다.
   */
  onStarted?: (runId: string) => Promise<void>;
}

/**
 * 워커가 부르는 흐름: (대기이면) PR head 확인 → 분류 단계 → 테스트 중까지 왔으면 테스트 단계.
 * 테스트 단계 결과에는 stage: "test"를 붙인다(실패·시간 초과도 승인 대기로 가고 test.result에 표시).
 */
export async function processRunThroughTests(
  deps: WorkerPipelineDeps,
  runId: string,
): Promise<ProcessRunThroughTestsResult> {
  // 웹훅 도착 순서 역전 대응 (spec 1절 한계, 결정 C): 대기인 작업만 GitHub에 묻는다.
  // 여기서 읽은 상태는 잠그지 않은 값이다. 실제로 대기인지는 분류 단계의 첫 전이(잠금 → 확인)가 다시 확인한다.
  if ((await findRunStatus(deps.pool, runId)) === "queued") {
    const ref = await findRunRef(deps.pool, runId);
    if (ref !== null) {
      const head = await checkPullRequestHead(deps, runId, ref);
      if (head.outcome === "stale") {
        return { outcome: "stale_head", headSha: head.headSha, newRunId: head.newRunId, enqueued: head.enqueued };
      }
    }
  }

  if (deps.classification !== undefined) return processRunWithClassification(deps, deps.classification, runId);

  const classified = await processRun(deps, runId);
  if (classified.outcome !== "advanced" || classified.status !== "testing") return classified;
  return { ...(await runTestStage(deps, runId)), stage: "test" };
}

/**
 * U6 분류 흐름 (spec 4절):
 * 대기 → 분류 중 → 규칙(문서·lock만) → 승인 대기
 *                → 분석 생략(diff 상한·하루 호출 상한) → 테스트 중 → (테스트 단계) → 승인 대기
 *                → 경량 모델 false → 테스트 중 → … / true → 고성능 분석 중 → 테스트 중(바뀐 파일 + 영향 파일) → …
 *                → LLM 실패 → 실패(retry_exhausted | llm_non_retryable)
 * 고성능 분석 중 → 하루 호출 상한 → 분석 없이 테스트 중(바뀐 파일만) / 고성능 분석 실패 → 실패
 * 분류·분석은 트랜잭션 밖에서 한다. 그 사이 밀려났으면 다음 전이가 false가 되고 손 뗀다.
 */
async function processRunWithClassification(
  deps: WorkerPipelineDeps,
  stage: ClassificationStageDeps,
  runId: string,
): Promise<ProcessRunThroughTestsResult> {
  if (!(await transitionRun(deps.pool, runId, "queued", "classifying"))) {
    deps.log(`run ${runId}: 대기 상태가 아니어서 손 뗌 (처리 중이거나 끝났거나 없는 작업)`);
    return { outcome: "skipped" };
  }
  if (deps.onStarted !== undefined) await deps.onStarted(runId);
  const ref = await findRunRef(deps.pool, runId);
  // 방금 전이한 작업이다. 줄은 지우지 않으므로 없을 수 없다
  if (ref === null) throw new Error(`run ${runId}: 분류 중인데 작업이 없음`);

  // 여기서 던진 오류(GitHub 조회 실패 등)는 워커까지 올라가고, 작업은 분류 중으로 남아 재조정 작업이 처리한다
  const classifyDeps = { ...stage, pool: deps.pool, github: deps.github, log: deps.log };
  const { report, changedFiles, diff } = await classifyRun(classifyDeps, runId, ref);
  const info: ClassificationInfo = { classification: report, deepAnalysis: null };

  if (report.by === "light_model_failed") {
    const reason = report.failureReason;
    if (!(await failRun(deps.pool, runId, "classifying", reason))) {
      deps.log(`run ${runId}: 분류 중에 상태가 바뀌어서(밀려남 등) 실패 처리 안 함`);
      return { outcome: "abandoned", at: "classifying", ...info };
    }
    return { outcome: "failed", reason, ...info };
  }

  const next = nextStatusAfter(report);

  if (!(await transitionRun(deps.pool, runId, "classifying", next))) {
    deps.log(`run ${runId}: 분류 중에 상태가 바뀌어서(밀려남 등) 손 뗌`);
    return { outcome: "abandoned", at: "classifying", ...info };
  }
  if (next === "awaiting_approval") return { outcome: "advanced", status: next, ...info };

  if (next === "analyzing") {
    // 고성능 분석 중으로 가는 길은 경량 모델 true 하나뿐이다
    if (report.by !== "light_model") throw new Error(`run ${runId}: 경량 모델 판단 없이 고성능 분석 중`);
    // 고성능 분석 결과는 추천일 뿐이다: 다음 상태를 고르는 데 쓰지 않고, 걸러진 영향 파일만 테스트 선정에 더한다
    const skipped = await deepAnalysisSkipForDailyLimit({ ...stage, pool: deps.pool, log: deps.log }, runId);
    if (skipped !== null) {
      info.deepAnalysisSkipped = skipped;
    } else {
      try {
        info.deepAnalysis = await stage.deepAnalyzer.analyze({
          runId,
          ref,
          changedFiles,
          diff: diff ?? "",
          lightReason: report.reason,
        });
      } catch (err) {
        if (!(err instanceof DeepAnalysisFailedError)) throw err;
        deps.log(`run ${runId}: ${err.message}`);
        if (!(await failRun(deps.pool, runId, "analyzing", err.reason))) {
          deps.log(`run ${runId}: 고성능 분석 중에 상태가 바뀌어서(밀려남 등) 실패 처리 안 함`);
          return { outcome: "abandoned", at: "analyzing", ...info };
        }
        return { outcome: "failed", reason: err.reason, ...info };
      }
    }
    if (!(await transitionRun(deps.pool, runId, "analyzing", "testing"))) {
      deps.log(`run ${runId}: 고성능 분석 중에 상태가 바뀌어서(밀려남 등) 손 뗌`);
      return { outcome: "abandoned", at: "analyzing", ...info };
    }
  }
  const impactedFiles = info.deepAnalysis?.impactedFiles ?? [];
  return { ...(await runTestStage(deps, runId, { impactedFiles })), stage: "test", ...info };
}
