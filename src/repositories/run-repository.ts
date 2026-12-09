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
