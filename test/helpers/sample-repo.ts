import { fileURLToPath } from "node:url";
import type pg from "pg";

// 테스트 실행 단계 테스트 헬퍼: 샘플 저장소 위치와 시도 기록 조회

export const SAMPLE_REPO_DIR = fileURLToPath(new URL("../fixtures/sample-repo/", import.meta.url));

/** 샘플 저장소 src/slow.test.ts는 약 3초 걸린다. 이보다 훨씬 짧은 제한 시간 */
export const SHORT_TIMEOUT_MS = 500;
/** 통과·실패 테스트가 넉넉히 끝나는 제한 시간 */
export const ROOMY_TIMEOUT_MS = 20_000;

export interface AttemptRow {
  kind: string;
  result: string;
  errorKind: string | null;
  startedAt: Date;
  finishedAt: Date | null;
  durationMs: number | null;
  detail: {
    mode: string;
    selectedTests: string[];
    untestedFiles: string[];
    exitCode: number | null;
    signal: string | null;
    outputTail: string;
  } | null;
}

export async function attemptsFor(pool: pg.Pool, runId: string): Promise<AttemptRow[]> {
  const res = await pool.query<AttemptRow>(
    `SELECT kind, result, error_kind AS "errorKind", started_at AS "startedAt", finished_at AS "finishedAt",
            duration_ms AS "durationMs", detail
       FROM run_attempts WHERE run_id = $1 ORDER BY id`,
    [runId],
  );
  return res.rows;
}
