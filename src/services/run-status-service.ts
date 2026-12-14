import type pg from "pg";
import { withTransaction } from "../db.js";
import {
  incrementReanalysisCount,
  setApprovalDecision,
  setFailureReason,
  transitionStatus,
  type FailureReason,
} from "../repositories/run-repository.js";
import { assertAllowedTransition, type RunStatus } from "../run-status.js";

/**
 * 상태 전이 1번 = 트랜잭션 1번 (spec 2절).
 * 허용 전이 목록에 없으면 트랜잭션을 열기 전에 DisallowedTransitionError를 던진다.
 * 바꿨으면 true, 현재 상태가 expectedFrom이 아니어서 손 뗐으면 false.
 *
 * 트랜잭션은 잠금 → 확인 → 변경만 하고 바로 커밋한다. LLM 호출·테스트 실행처럼 오래 걸리는 단계는
 * 이 함수 밖에서, 트랜잭션·잠금 없이 한다.
 */
export async function transitionRun(
  pool: pg.Pool,
  runId: string,
  expectedFrom: RunStatus,
  to: RunStatus,
): Promise<boolean> {
  assertAllowedTransition(expectedFrom, to);
  return withTransaction(pool, (client) => transitionStatus(client, runId, expectedFrom, to));
}

/**
 * 처리 중 상태 → 실패 + 실패 사유 기록을 한 트랜잭션으로 (spec 2절·3절).
 * transitionStatus가 true일 때만 사유를 쓴다. 상태가 예상과 달라 손 뗐으면 아무것도 바꾸지 않고 false.
 */
export async function failRun(
  pool: pg.Pool,
  runId: string,
  expectedFrom: RunStatus,
  reason: FailureReason,
): Promise<boolean> {
  assertAllowedTransition(expectedFrom, "failed");
  return withTransaction(pool, async (client) => {
    if (!(await transitionStatus(client, runId, expectedFrom, "failed"))) return false;
    await setFailureReason(client, runId, reason);
    return true;
  });
}

export type ApprovalDecision = "approved" | "rejected";

/**
 * 승인 대기 → 승인됨/거절됨 + 결정한 사람·시각 기록을 한 트랜잭션으로 (spec 2절·6절).
 * transitionRun과 같은 잠금 → 확인 → 변경(transitionStatus)이고, true일 때만 결정자를 쓴다.
 * 승인 대기가 아니면(밀려남·이미 처리됨) 아무것도 바꾸지 않고 false.
 */
export async function decideRun(
  pool: pg.Pool,
  runId: string,
  decision: ApprovalDecision,
  decidedBy: string,
): Promise<boolean> {
  assertAllowedTransition("awaiting_approval", decision);
  return withTransaction(pool, async (client) => {
    if (!(await transitionStatus(client, runId, "awaiting_approval", decision))) return false;
    await setApprovalDecision(client, runId, decidedBy);
    return true;
  });
}

/** 재분석 상한 (spec 5절: 재분석 1회) */
export const MAX_REANALYSIS = 1;

/** 재분석 상한이라 트랜잭션을 되돌리기 위한 신호(밖으로 나가지 않는다) */
class ReanalysisLimitRollback extends Error {}

export type EnterRootCauseResult =
  /** 테스트 중 → 고성능 분석 중 + 재분석 횟수 +1 */
  | "entered"
  /** 재분석 횟수가 이미 상한: 아무것도 바꾸지 않음(테스트 중 그대로) */
  | "limit_reached"
  /** 테스트 중이 아님(밀려남 등): 아무것도 바꾸지 않음 */
  | "abandoned";

/**
 * 원인 분석에 들어간다: 테스트 중 → 고성능 분석 중 전이와 재분석 횟수 +1을 한 트랜잭션으로 (spec 2절).
 * 잠금 → 상태 확인 → 변경 뒤, 횟수가 이미 상한이면 롤백해서 전이도 되돌린다.
 */
export async function enterRootCauseAnalysis(
  pool: pg.Pool,
  runId: string,
  maxReanalysis: number = MAX_REANALYSIS,
): Promise<EnterRootCauseResult> {
  assertAllowedTransition("testing", "analyzing");
  try {
    return await withTransaction(pool, async (client) => {
      if (!(await transitionStatus(client, runId, "testing", "analyzing"))) return "abandoned";
      if (!(await incrementReanalysisCount(client, runId, maxReanalysis))) throw new ReanalysisLimitRollback();
      return "entered";
    });
  } catch (err) {
    if (err instanceof ReanalysisLimitRollback) return "limit_reached";
    throw err;
  }
}
