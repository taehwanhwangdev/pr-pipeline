import type pg from "pg";
import { withTransaction } from "../db.js";
import type { RunQueue } from "../queue.js";
import { findRunStatus, resetReanalysisCount, setFailureReason, transitionStatus } from "../repositories/run-repository.js";
import { assertAllowedTransition, type RunStatus } from "../run-status.js";

// 수동 재처리 (spec 3절): 실패 → 대기 + 재분석 횟수 0 + 실패 사유 지움, 한 트랜잭션 / 커밋한 뒤 큐 등록.
// 대기로 돌아간 작업은 워커가 분류부터 다시 처리한다. 이전 시도는 시도 기록에 남아 있다.

export interface RequeueDeps {
  pool: pg.Pool;
  queue: RunQueue;
}

export type RequeueResult =
  /** 대기로 돌리고 큐에 등록함 */
  | { outcome: "requeued" }
  /** 대기로 돌렸지만 큐 등록이 실패함. 대기 상태라 재조정 작업이 다시 등록한다 */
  | { outcome: "enqueue_failed"; error: unknown }
  /** 실패 상태가 아니어서 아무것도 바꾸지 않음 */
  | { outcome: "not_failed"; status: RunStatus }
  | { outcome: "not_found" };

type TransactionOutcome = { moved: true } | { moved: false; status: RunStatus | null };

export async function requeueRun(deps: RequeueDeps, runId: string): Promise<RequeueResult> {
  assertAllowedTransition("failed", "queued");

  const tx = await withTransaction(deps.pool, async (client): Promise<TransactionOutcome> => {
    if (!(await transitionStatus(client, runId, "failed", "queued"))) {
      // transitionStatus가 줄을 잠근 채라 같은 트랜잭션 안에서 읽은 상태는 그 판단과 같다
      return { moved: false, status: await findRunStatus(client, runId) };
    }
    await resetReanalysisCount(client, runId);
    await setFailureReason(client, runId, null);
    return { moved: true };
  });

  if (!tx.moved) {
    return tx.status === null ? { outcome: "not_found" } : { outcome: "not_failed", status: tx.status };
  }

  // 커밋한 뒤 등록한다. 등록 전에 커밋해야 워커가 받았을 때 대기 상태를 본다.
  try {
    await deps.queue.enqueue(runId);
  } catch (error) {
    return { outcome: "enqueue_failed", error };
  }
  return { outcome: "requeued" };
}
