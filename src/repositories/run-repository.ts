import type pg from "pg";
import type { RunStatus } from "../run-status.js";

// 상태 전이 SQL (spec 2절 "상태를 바꾸는 방법"). CLAUDE.md 규칙 4: 본문은 직접 작성한다.
// 허용 전이인지는 호출 전에 서비스가 확인한다(assertAllowedTransition). 여기서는 다시 확인하지 않는다.

// TODO(직접 작성): pipeline_runs에서 runId 줄을 잠그고(행 잠금) → 현재 상태가 expectedFrom인지 확인 →
// 맞으면 status = to, status_changed_at = now()로 바꾼다.
// 바꿨으면 true. 줄이 없거나 현재 상태가 예상과 다르면 아무것도 바꾸지 않고 false(손 뗌).
// 반드시 트랜잭션 안에서 호출한다: 잠금은 커밋·롤백 때 풀리므로, 트랜잭션 밖(자동 커밋)에서 부르면
// 잠금이 문장 하나가 끝나자마자 풀려 "확인 → 변경" 사이에 다른 워커가 끼어들 수 있다.
// 서비스의 transitionRun이 전이 1번마다 withTransaction으로 감싸서 부른다.
export async function transitionStatus(
  client: pg.ClientBase,
  runId: string,
  expectedFrom: RunStatus,
  to: RunStatus,
): Promise<boolean> {
  const result = await client.query<{ status: string }>(
    `SELECT status FROM pipeline_runs WHERE id=$1 FOR NO KEY UPDATE`,
    [runId],
  );

  const currentStatus = result.rows[0]?.status;
  if (currentStatus !== expectedFrom) {
    return false;
  }

  await client.query(
    `UPDATE pipeline_runs SET status = $2, status_changed_at = now() WHERE id = $1`,
    [runId, to],
  );

  return true;
}

// 아래는 직접 작성 대상(웹훅 멱등·상태 전이)이 아닌 단순 조회다.

export interface RunRef {
  repo: string;
  prNumber: number;
  headSha: string;
}

/** 작업이 가리키는 PR 커밋. 없는 작업이면 null */
export async function findRunRef(client: pg.ClientBase | pg.Pool, runId: string): Promise<RunRef | null> {
  const result = await client.query<RunRef>(
    `SELECT repo, pr_number AS "prNumber", head_sha AS "headSha" FROM pipeline_runs WHERE id = $1`,
    [runId],
  );
  return result.rows[0] ?? null;
}

/** 작업의 현재 상태. 없는 작업이면 null */
export async function findRunStatus(client: pg.ClientBase | pg.Pool, runId: string): Promise<RunStatus | null> {
  const result = await client.query<{ status: RunStatus }>(`SELECT status FROM pipeline_runs WHERE id = $1`, [
    runId,
  ]);
  return result.rows[0]?.status ?? null;
}

export interface StaleRun {
  id: string;
  status: RunStatus;
}

/**
 * 재조정 작업용: statuses 중 하나이고 상태가 바뀐 지 olderThanMs보다 오래된 작업 (오래된 순).
 * 시각 비교는 DB의 now() 기준(앱과 DB의 시계 차이 방지). 잠그지 않는 조회다.
 * 바꾸는 쪽은 한 줄씩 transitionStatus(잠금 → 확인 → 변경)로 다시 확인한다.
 */
export async function findStaleRuns(
  client: pg.ClientBase | pg.Pool,
  statuses: readonly RunStatus[],
  olderThanMs: number,
): Promise<StaleRun[]> {
  const result = await client.query<StaleRun>(
    `SELECT id, status
       FROM pipeline_runs
      WHERE status = ANY($1::text[])
        AND status_changed_at < now() - $2::bigint * interval '1 millisecond'
      ORDER BY status_changed_at, id`,
    [statuses, olderThanMs],
  );
  return result.rows;
}

/**
 * 수동 재처리용: 재분석 횟수를 0으로 되돌린다. 실패 → 대기 전이와 같은 트랜잭션 안에서 부른다.
 * 상태 확인은 하지 않는다(호출하는 쪽이 transitionStatus로 이미 잠그고 확인했다).
 */
export async function resetReanalysisCount(client: pg.ClientBase, runId: string): Promise<void> {
  await client.query(`UPDATE pipeline_runs SET reanalysis_count = 0 WHERE id = $1`, [runId]);
}

/**
 * 원인 분석에 들어갈 때 재분석 횟수 +1 (spec 2절 "테스트 중 → 고성능 분석 중: 재분석 횟수 +1", 5절 상한 1회).
 * 테스트 중 → 고성능 분석 중 전이(transitionStatus가 true)와 같은 트랜잭션 안에서, 그 뒤에만 부른다
 * (줄이 이미 잠겨 있고 상태도 확인됐다). 이미 max 이상이면 바꾸지 않고 false: 부르는 쪽이 트랜잭션을 롤백한다.
 */
export async function incrementReanalysisCount(client: pg.ClientBase, runId: string, max: number): Promise<boolean> {
  const result = await client.query(
    `UPDATE pipeline_runs
        SET reanalysis_count = reanalysis_count + 1
      WHERE id = $1
        AND reanalysis_count < $2`,
    [runId, max],
  );
  return result.rowCount === 1;
}

/** 실패 사유 (pipeline_runs.failure_reason CHECK와 같은 값) */
export type FailureReason = "timeout" | "retry_exhausted" | "llm_non_retryable";

/**
 * 실패 사유를 기록하거나(reason) 지운다(null). 상태 전이와 같은 트랜잭션 안에서,
 * transitionStatus가 true를 돌려준 뒤에만 부른다(줄이 이미 잠겨 있고 상태도 확인됐다).
 */
export async function setFailureReason(
  client: pg.ClientBase,
  runId: string,
  reason: FailureReason | null,
): Promise<void> {
  await client.query(`UPDATE pipeline_runs SET failure_reason = $2 WHERE id = $1`, [runId, reason]);
}

/**
 * 승인·거절한 사람과 시각을 기록한다 (spec 2절 approved_by·approved_at, 6절).
 * 거절도 같은 칸에 남긴다(결정한 사람·시각). 승인 대기 → 승인됨/거절됨 전이와 같은 트랜잭션 안에서,
 * transitionStatus가 true를 돌려준 뒤에만 부른다(줄이 이미 잠겨 있고 상태도 확인됐다).
 * 시각은 DB now()(트랜잭션 시작 시각, 전이의 status_changed_at과 같다).
 */
export async function setApprovalDecision(client: pg.ClientBase, runId: string, decidedBy: string): Promise<void> {
  await client.query(`UPDATE pipeline_runs SET approved_by = $2, approved_at = now() WHERE id = $1`, [
    runId,
    decidedBy,
  ]);
}
