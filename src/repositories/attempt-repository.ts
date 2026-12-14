import type pg from "pg";

// 시도 기록 run_attempts (spec 2절): LLM·테스트·외부 호출 1회당 1줄. 비용·지연 측정의 원천.

export type AttemptKind =
  | "rule_classify"
  | "light_classify"
  | "deep_analyze"
  | "test_run"
  | "test_rerun"
  | "root_cause"
  | "slack"
  | "commit_status";

export interface NewRunAttempt {
  runId: string;
  kind: AttemptKind;
  model?: string | null;
  startedAt: Date;
  finishedAt: Date | null;
  durationMs: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  costUsd?: string | null;
  result: string;
  errorKind?: string | null;
  detail?: unknown;
}

/** 시도 기록 1줄 추가. 새 줄 id를 돌려준다 */
export async function insertRunAttempt(client: pg.ClientBase | pg.Pool, attempt: NewRunAttempt): Promise<string> {
  const result = await client.query<{ id: string }>(
    `INSERT INTO run_attempts
       (run_id, kind, model, started_at, finished_at, duration_ms,
        input_tokens, output_tokens, cost_usd, result, error_kind, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     RETURNING id`,
    [
      attempt.runId,
      attempt.kind,
      attempt.model ?? null,
      attempt.startedAt,
      attempt.finishedAt,
      attempt.durationMs,
      attempt.inputTokens ?? null,
      attempt.outputTokens ?? null,
      attempt.costUsd ?? null,
      attempt.result,
      attempt.errorKind ?? null,
      attempt.detail === undefined ? null : JSON.stringify(attempt.detail),
    ],
  );
  const id = result.rows[0]?.id;
  if (id === undefined) throw new Error("run_attempts insert returned no row");
  return id;
}

/** 하루 호출 수 상한(spec 4절)에 세는 LLM 시도 종류 */
export const LLM_ATTEMPT_KINDS: readonly AttemptKind[] = ["light_classify", "deep_analyze", "root_cause"];

/**
 * 오늘 LLM 호출 수: LLM 종류 시도 기록 중 started_at이 DB now()의 오늘(세션 시간대 기준 0시 이후)인 줄 수.
 * 성공·실패와 상관없이 호출 1번 = 1줄로 센다. 잠그지 않는 조회다(상한은 근사치로 충분하다).
 */
export async function countLlmCallsToday(client: pg.ClientBase | pg.Pool): Promise<number> {
  const result = await client.query<{ count: number }>(
    `SELECT count(*)::int AS count
       FROM run_attempts
      WHERE kind = ANY($1::text[])
        AND started_at >= date_trunc('day', now())`,
    [LLM_ATTEMPT_KINDS],
  );
  return result.rows[0]?.count ?? 0;
}

/** 승인 메시지(U9)가 읽는 고성능 분석 결과: 가장 최근 성공한 deep_analyze 시도의 detail */
export interface StoredDeepAnalysis {
  riskLevel: "low" | "medium" | "high";
  summary: string;
  /** 걸러진 영향 파일 */
  impactedFiles: string[];
  reviewPoints: string[];
  model: string | null;
  finishedAt: Date | null;
}

/** 작업의 가장 최근 성공한 고성능 분석 결과. 분석하지 않았으면(또는 전부 실패) null */
export async function findLatestDeepAnalysis(
  client: pg.ClientBase | pg.Pool,
  runId: string,
): Promise<StoredDeepAnalysis | null> {
  const result = await client.query<StoredDeepAnalysis>(
    `SELECT detail->>'riskLevel' AS "riskLevel",
            detail->>'summary' AS "summary",
            detail->'impactedFiles' AS "impactedFiles",
            detail->'reviewPoints' AS "reviewPoints",
            model,
            finished_at AS "finishedAt"
       FROM run_attempts
      WHERE run_id = $1
        AND kind = 'deep_analyze'
        AND result = 'succeeded'
      ORDER BY id DESC
      LIMIT 1`,
    [runId],
  );
  return result.rows[0] ?? null;
}

/**
 * 승인 메시지(U9)가 읽는 테스트 실패 후속 처리 결과: detail에 followUp이 있는 가장 최근 줄의 followUp.
 * (test_rerun: 불안정 의심 / root_cause: 원인 분석 + 거절 권고 / rule_classify: 원인 분석 생략)
 * 테스트가 처음에 통과했거나 후속 처리를 하지 않았으면 null. 값의 모양은 services/test-follow-up.ts의 TestFollowUp
 */
export async function findTestFollowUp(client: pg.ClientBase | pg.Pool, runId: string): Promise<unknown> {
  const result = await client.query<{ followUp: unknown }>(
    `SELECT detail->'followUp' AS "followUp"
       FROM run_attempts
      WHERE run_id = $1
        AND detail ? 'followUp'
      ORDER BY id DESC
      LIMIT 1`,
    [runId],
  );
  return result.rows[0]?.followUp ?? null;
}

/** 승인 메시지(U9)가 읽는 테스트 결과: 가장 최근 test_run 1줄과 그 뒤의 test_rerun 1줄 */
export interface StoredTestRun {
  result: string;
  /** TestRunAttemptDetail (services/test-stage.ts). 읽는 쪽이 모양을 확인한다 */
  detail: unknown;
  /** 실패한 테스트 재실행 결과. 재실행하지 않았으면 null */
  rerunResult: string | null;
}

export async function findLatestTestRun(client: pg.ClientBase | pg.Pool, runId: string): Promise<StoredTestRun | null> {
  const result = await client.query<StoredTestRun>(
    `SELECT t.result,
            t.detail,
            (SELECT r.result
               FROM run_attempts r
              WHERE r.run_id = t.run_id
                AND r.kind = 'test_rerun'
                AND r.id > t.id
              ORDER BY r.id DESC
              LIMIT 1) AS "rerunResult"
       FROM run_attempts t
      WHERE t.run_id = $1
        AND t.kind = 'test_run'
      ORDER BY t.id DESC
      LIMIT 1`,
    [runId],
  );
  return result.rows[0] ?? null;
}

/** 승인 메시지(U9)가 읽는 규칙 판단(rule_classify) 줄: 문서만 변경·분석 생략·원인 분석 생략 표시 (오래된 순) */
export async function findRuleDecisions(
  client: pg.ClientBase | pg.Pool,
  runId: string,
): Promise<{ result: string; detail: unknown }[]> {
  const result = await client.query<{ result: string; detail: unknown }>(
    `SELECT result, detail
       FROM run_attempts
      WHERE run_id = $1
        AND kind = 'rule_classify'
      ORDER BY id`,
    [runId],
  );
  return result.rows;
}
