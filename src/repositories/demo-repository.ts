import type pg from "pg";

// 가짜 모드 데모(npm run demo)의 진행 표시용 조회. 읽기만 한다(웹훅 멱등·상태 전이 SQL이 아님).

export interface DemoRunRow {
  id: string;
  prNumber: number;
  headSha: string;
  status: string;
  statusChangedAt: Date;
  createdAt: Date;
  reanalysisCount: number;
  failureReason: string | null;
  approvedBy: string | null;
}

/** 이 저장소의 작업 전부 (데모는 실행할 때마다 새 저장소 이름을 쓴다) */
export async function listRunsForRepo(pool: pg.Pool, repo: string): Promise<DemoRunRow[]> {
  const result = await pool.query<DemoRunRow>(
    `SELECT id::text AS id, pr_number AS "prNumber", head_sha AS "headSha", status,
            status_changed_at AS "statusChangedAt", created_at AS "createdAt",
            reanalysis_count AS "reanalysisCount", failure_reason AS "failureReason", approved_by AS "approvedBy"
       FROM pipeline_runs
      WHERE repo = $1
      ORDER BY pipeline_runs.id`,
    [repo],
  );
  return result.rows;
}

export interface DemoAttemptRow {
  id: string;
  runId: string;
  kind: string;
  model: string | null;
  startedAt: Date;
  finishedAt: Date | null;
  durationMs: number | null;
  result: string;
  errorKind: string | null;
  detail: unknown;
}

/** 이 작업들의 시도 기록 중 afterId보다 뒤의 것 (id 순). id는 text로 돌려주므로 정렬은 원래 칸(bigint)으로 한다 */
export async function listAttemptsAfter(pool: pg.Pool, runIds: readonly string[], afterId: string): Promise<DemoAttemptRow[]> {
  const result = await pool.query<DemoAttemptRow>(
    `SELECT id::text AS id, run_id::text AS "runId", kind, model, started_at AS "startedAt",
            finished_at AS "finishedAt", duration_ms AS "durationMs", result, error_kind AS "errorKind", detail
       FROM run_attempts
      WHERE run_id = ANY($1::bigint[]) AND run_attempts.id > $2::bigint
      ORDER BY run_attempts.id`,
    [runIds, afterId],
  );
  return result.rows;
}
