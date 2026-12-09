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
