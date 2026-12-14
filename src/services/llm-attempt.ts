import type pg from "pg";
import { LlmError, type LlmClient, type LlmRequest, type LlmResponse } from "../llm.js";
import { insertRunAttempt, type AttemptKind } from "../repositories/attempt-repository.js";
import { withLlmRetry, type RetryPolicy, type RetryResult, type RetryTiming } from "./llm-retry.js";

// LLM 호출 1단계 = 요청 1개 + 재시도(withLlmRetry) + 시도마다 기록 1줄 (spec 4절).
// 고성능 분석(deep_analyze)과 원인 분석(root_cause)이 같이 쓴다. 경량 분류(U6)는 따로 구현되어 있다.

export interface RecordedLlmCall<T> {
  pool: pg.Pool;
  runId: string;
  kind: AttemptKind;
  llm: LlmClient;
  request: LlmRequest;
  /** 모델 출력 검증. 맞지 않으면 LlmError("invalid_response")를 던진다(재시도 1회 대상) */
  parse: (text: string) => T;
  /** 성공한 시도의 detail에 더할 값 */
  successDetail: (value: T) => Record<string, unknown>;
  retry: RetryPolicy;
  timing?: RetryTiming | undefined;
}

/** 실패(재시도 소진·재시도 안 하는 오류)는 ok: false로 돌려준다. LlmError가 아닌 오류는 그대로 던진다 */
export async function callLlmRecorded<T>(call: RecordedLlmCall<T>): Promise<RetryResult<T>> {
  return withLlmRetry(
    async (attemptNumber) => {
      const startedAt = new Date();
      const base = { call, startedAt, attemptNumber };
      let response: LlmResponse;
      try {
        response = await call.llm.complete(call.request);
      } catch (err) {
        if (err instanceof LlmError) await record({ ...base, model: call.llm.model, error: err });
        throw err;
      }
      const tokens = { inputTokens: response.inputTokens, outputTokens: response.outputTokens };
      let value: T;
      try {
        value = call.parse(response.text);
      } catch (err) {
        // 호출은 됐으므로 토큰도 기록한다
        if (err instanceof LlmError) await record({ ...base, model: response.model, tokens, error: err });
        throw err;
      }
      await record({ ...base, model: response.model, tokens, detail: call.successDetail(value) });
      return value;
    },
    call.retry,
    call.timing,
  );
}

async function record<T>(attempt: {
  call: RecordedLlmCall<T>;
  startedAt: Date;
  attemptNumber: number;
  model: string;
  tokens?: { inputTokens: number | null; outputTokens: number | null };
  detail?: Record<string, unknown>;
  error?: LlmError;
}): Promise<void> {
  const finishedAt = new Date();
  const { error } = attempt;
  await insertRunAttempt(attempt.call.pool, {
    runId: attempt.call.runId,
    kind: attempt.call.kind,
    model: attempt.model,
    startedAt: attempt.startedAt,
    finishedAt,
    durationMs: finishedAt.getTime() - attempt.startedAt.getTime(),
    inputTokens: attempt.tokens?.inputTokens ?? null,
    outputTokens: attempt.tokens?.outputTokens ?? null,
    result: error === undefined ? "succeeded" : "failed",
    errorKind: error?.kind ?? null,
    // 오류 메시지는 실제 구현이 키를 가린 뒤 만든 것이다
    detail:
      error === undefined
        ? { attempt: attempt.attemptNumber, ...attempt.detail }
        : { attempt: attempt.attemptNumber, status: error.status, code: error.code, message: error.message.slice(0, 300) },
  });
}
