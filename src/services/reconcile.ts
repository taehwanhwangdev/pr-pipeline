import type pg from "pg";
import type { RunQueue } from "../queue.js";
import { findStaleRuns } from "../repositories/run-repository.js";
import { PROCESSING_STATUSES } from "../run-status.js";
import { failRun } from "./run-status-service.js";

// 재조정 작업 1회 실행 (spec 3절). DB와 큐에 따로 쓰는 틈(이중 쓰기)을 메운다.
// a. 처리 중 상태로 멈춘 작업 → 실패(시간 초과)
// b. 등록이 빠졌을 수 있는 오래된 대기 작업 → 큐에 다시 등록(같은 ID가 큐에 있으면 BullMQ가 무시)
// 승인 대기·끝 상태는 조회 대상이 아니므로 건드리지 않는다(승인 대기는 만료 없음).

export interface ReconcileDeps {
  pool: pg.Pool;
  queue: RunQueue;
  log: (message: string, error?: unknown) => void;
  /** 멈춘 작업을 실패로 바꾼 뒤(커밋 뒤) 부른다. U9: 커밋 상태 error. 던지지 않아야 한다 */
  onRunFailed?: (runId: string) => Promise<void>;
}

export interface ReconcileOptions {
  /** 처리 중 상태로 이보다 오래 머문 작업은 멈춘 것으로 보고 실패 처리한다 (STUCK_RUN_TIMEOUT_MS) */
  stuckRunTimeoutMs: number;
  /** 대기 상태로 이보다 오래 머문 작업은 큐에 다시 등록한다 (RECONCILE_QUEUED_AGE_MS) */
  queuedAgeMs: number;
}

export interface ReconcileResult {
  /** 이번 회차에 실패로 바꾼 작업 */
  failed: string[];
  /** 조회 뒤 그 사이 워커가 먼저 상태를 바꿔서 손 뗀 작업 */
  skipped: string[];
  /** 큐에 다시 등록한 작업 */
  requeued: string[];
  /** 큐 등록이 실패한 작업. 대기 상태 그대로라 다음 회차에 다시 시도한다 */
  enqueueFailed: string[];
}

export async function reconcileOnce(deps: ReconcileDeps, options: ReconcileOptions): Promise<ReconcileResult> {
  const result: ReconcileResult = { failed: [], skipped: [], requeued: [], enqueueFailed: [] };

  // a. 멈춘 작업: 한 줄씩 기존 전이 경로(잠금 → 확인 → 변경)로 바꾸고, 같은 트랜잭션에서 사유를 기록한다.
  // 조회와 전이 사이에 워커가 다음 단계로 옮겼으면 상태가 달라서 false → 건드리지 않는다.
  // 같은 상태로 다시 들어온 작업은 구분하지 못한다(ABA, spec 10절 미결).
  const stuck = await findStaleRuns(deps.pool, PROCESSING_STATUSES, options.stuckRunTimeoutMs);
  for (const run of stuck) {
    if (await failRun(deps.pool, run.id, run.status, "timeout")) {
      deps.log(`run ${run.id}: ${run.status} 상태로 멈춰서 실패 처리 (사유: 시간 초과)`);
      result.failed.push(run.id);
      if (deps.onRunFailed !== undefined) await deps.onRunFailed(run.id);
    } else {
      result.skipped.push(run.id);
    }
  }

  // b. 오래된 대기 작업: 큐에 다시 등록. 큐에 이미 있으면 무시되고, 워커는 대기일 때만 진행한다.
  const queued = await findStaleRuns(deps.pool, ["queued"], options.queuedAgeMs);
  for (const run of queued) {
    try {
      await deps.queue.enqueue(run.id);
      result.requeued.push(run.id);
    } catch (err) {
      deps.log(`run ${run.id}: 큐 재등록 실패, 다음 회차에 다시 시도`, err);
      result.enqueueFailed.push(run.id);
    }
  }

  return result;
}
