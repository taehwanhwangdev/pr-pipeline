import { isRetryableLlmError, LlmError } from "../llm.js";

// LLM 호출 재시도 (spec 4절 재시도 표). 지수 백오프 + 지터, 429 등은 서버가 알려 준 대기 시간(Retry-After) 우선.
// 시도 기록은 attempt 함수(부르는 쪽)가 시도마다 남긴다.

export interface RetryPolicy {
  /** 첫 호출을 뺀 재시도 최대 횟수 [임시] (LLM_MAX_RETRIES) */
  maxRetries: number;
  /** 첫 재시도의 기준 대기 시간 [임시] */
  baseDelayMs: number;
  /** 백오프 대기 시간 상한 [임시] */
  maxDelayMs: number;
  /**
   * Retry-After가 이보다 길면 기다리지 않고 재시도 소진으로 끝낸다 [임시].
   * 워커가 오래 붙잡혀 멈춘 작업 판정(STUCK_RUN_TIMEOUT_MS)에 걸리는 것을 막는다.
   */
  maxRetryAfterMs: number;
}

export const DEFAULT_RETRY_DELAYS: Omit<RetryPolicy, "maxRetries"> = {
  baseDelayMs: 1_000,
  maxDelayMs: 30_000,
  maxRetryAfterMs: 60_000,
};

/** 응답 형식 오류는 1회만 재시도한다 (spec 4절) */
const MAX_FORMAT_RETRIES = 1;

export interface RetryTiming {
  sleep: (ms: number) => Promise<void>;
  /** [0, 1) 난수. 지터용 */
  random: () => number;
}

/** 기본값: 전역 setTimeout(테스트에서는 vi.useFakeTimers로 바꿀 수 있다)과 Math.random */
export const DEFAULT_RETRY_TIMING: RetryTiming = {
  sleep: (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    }),
  random: Math.random,
};

export type RetryFailureReason = "retry_exhausted" | "llm_non_retryable";

export type RetryResult<T> =
  | { ok: true; value: T; attempts: number }
  | { ok: false; reason: RetryFailureReason; error: LlmError; attempts: number };

/**
 * attempt를 성공할 때까지 부른다. attempt는 실패하면 LlmError를 던진다(그 밖의 오류는 프로그램 오류로 보고 그대로 던진다).
 * - 재시도 안 하는 오류 → llm_non_retryable
 * - 재시도 상한, 응답 형식 오류 2번째, 너무 긴 Retry-After → retry_exhausted
 */
export async function withLlmRetry<T>(
  attempt: (attemptNumber: number) => Promise<T>,
  policy: RetryPolicy,
  timing: RetryTiming = DEFAULT_RETRY_TIMING,
): Promise<RetryResult<T>> {
  let retries = 0;
  let formatRetries = 0;
  for (;;) {
    const attemptNumber = retries + 1;
    try {
      return { ok: true, value: await attempt(attemptNumber), attempts: attemptNumber };
    } catch (err) {
      if (!(err instanceof LlmError)) throw err;
      if (!isRetryableLlmError(err.kind)) {
        return { ok: false, reason: "llm_non_retryable", error: err, attempts: attemptNumber };
      }
      const exhausted = { ok: false, reason: "retry_exhausted", error: err, attempts: attemptNumber } as const;
      if (err.kind === "invalid_response") {
        if (formatRetries >= MAX_FORMAT_RETRIES) return exhausted;
        formatRetries++;
      }
      if (retries >= policy.maxRetries) return exhausted;
      const delay = retryDelayMs(err, retries, policy, timing.random);
      if (delay === null) return exhausted;
      retries++;
      await timing.sleep(delay);
    }
  }
}

/**
 * 다음 재시도까지 기다릴 시간. retriesSoFar: 지금까지 한 재시도 수(0부터).
 * Retry-After가 있으면 그 값(상한을 넘으면 null = 재시도하지 않음).
 * 없으면 지수 백오프 상한 cap = min(maxDelay, base × 2^retriesSoFar)에서 [cap/2, cap) 사이 지터.
 */
export function retryDelayMs(
  error: LlmError,
  retriesSoFar: number,
  policy: RetryPolicy,
  random: () => number,
): number | null {
  if (error.retryAfterMs !== null) {
    return error.retryAfterMs > policy.maxRetryAfterMs ? null : error.retryAfterMs;
  }
  const cap = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** retriesSoFar);
  return Math.floor(cap / 2 + (random() * cap) / 2);
}
