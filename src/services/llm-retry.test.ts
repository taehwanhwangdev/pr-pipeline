import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LlmError } from "../llm.js";
import { retryDelayMs, withLlmRetry, type RetryPolicy } from "./llm-retry.js";

// LLM 재시도 (spec 4절 재시도 표). 실제 대기 대신 가짜 타이머(vi.useFakeTimers)로 시간을 넘긴다.

const POLICY: RetryPolicy = { maxRetries: 3, baseDelayMs: 1_000, maxDelayMs: 30_000, maxRetryAfterMs: 60_000 };
/** 지터를 고정해서 대기 시간을 예측할 수 있게 한다: random 0 → cap/2 */
const TIMING = {
  sleep: (ms: number) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    }),
  random: () => 0,
};

/** 정해 둔 순서로 오류를 던지고, 다 쓰면 "ok"를 돌려주는 attempt */
function scripted(...errors: LlmError[]): { attempt: () => Promise<string>; calls: () => number } {
  let calls = 0;
  return {
    attempt: () => {
      const error = errors[calls];
      calls++;
      return error === undefined ? Promise.resolve("ok") : Promise.reject(error);
    },
    calls: () => calls,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("withLlmRetry", () => {
  it("429 후 성공 → 2번 호출, Retry-After만큼 정확히 기다린다", async () => {
    const s = scripted(new LlmError("rate_limited", "429", { status: 429, retryAfterMs: 5_000 }));
    const result = withLlmRetry(s.attempt, POLICY, TIMING);

    await vi.advanceTimersByTimeAsync(4_999);
    expect(s.calls()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.calls()).toBe(2);
    await expect(result).resolves.toEqual({ ok: true, value: "ok", attempts: 2 });
  });

  it("Retry-After가 없으면 지수 백오프 (지터 0 기준 500 → 1000 → 2000ms)", async () => {
    const s = scripted(
      new LlmError("server", "503", { status: 503 }),
      new LlmError("timeout", "timeout"),
      new LlmError("network", "reset"),
    );
    const result = withLlmRetry(s.attempt, POLICY, TIMING);

    await vi.advanceTimersByTimeAsync(499);
    expect(s.calls()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.calls()).toBe(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(s.calls()).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.calls()).toBe(3);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(s.calls()).toBe(4);
    await expect(result).resolves.toMatchObject({ ok: true, attempts: 4 });
  });

  it("L5 재시도 상한 초과 → retry_exhausted, 호출 수 = 1 + maxRetries", async () => {
    const errors = Array.from({ length: 10 }, () => new LlmError("server", "500", { status: 500 }));
    const s = scripted(...errors);
    const result = withLlmRetry(s.attempt, POLICY, TIMING);

    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({ ok: false, reason: "retry_exhausted", attempts: 4 });
    expect(s.calls()).toBe(4);
  });

  it("L4 응답 형식 오류는 1회만 재시도 → 두 번째에 retry_exhausted", async () => {
    const s = scripted(new LlmError("invalid_response", "bad json"), new LlmError("invalid_response", "bad json"));
    const result = withLlmRetry(s.attempt, POLICY, TIMING);

    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({ ok: false, reason: "retry_exhausted", attempts: 2 });
    expect(s.calls()).toBe(2);
  });

  it.each([
    ["bad_request", 400],
    ["auth", 401],
    ["auth", 403],
    ["input_too_large", 400],
    ["quota_exceeded", 429],
  ] as const)("재시도 안 함: %s (%i) → 1번만 호출, llm_non_retryable", async (kind, status) => {
    const s = scripted(new LlmError(kind, "x", { status, retryAfterMs: 1_000 }));
    await expect(withLlmRetry(s.attempt, POLICY, TIMING)).resolves.toMatchObject({
      ok: false,
      reason: "llm_non_retryable",
      attempts: 1,
      error: { kind },
    });
    expect(s.calls()).toBe(1);
  });

  it("Retry-After가 상한보다 길면 기다리지 않고 retry_exhausted", async () => {
    const s = scripted(new LlmError("rate_limited", "429", { status: 429, retryAfterMs: 60_001 }));
    await expect(withLlmRetry(s.attempt, POLICY, TIMING)).resolves.toMatchObject({
      ok: false,
      reason: "retry_exhausted",
      attempts: 1,
    });
    expect(s.calls()).toBe(1);
  });

  it("LlmError가 아닌 오류(프로그램 오류)는 재시도하지 않고 그대로 던진다", async () => {
    let calls = 0;
    const attempt = (): Promise<string> => {
      calls++;
      return Promise.reject(new TypeError("bug"));
    };
    await expect(withLlmRetry(attempt, POLICY, TIMING)).rejects.toThrow("bug");
    expect(calls).toBe(1);
  });
});

describe("retryDelayMs", () => {
  const error = new LlmError("server", "500");

  it("지터: [cap/2, cap) 범위, cap은 maxDelayMs를 넘지 않는다", () => {
    expect(retryDelayMs(error, 0, POLICY, () => 0)).toBe(500);
    expect(retryDelayMs(error, 0, POLICY, () => 0.999)).toBe(999);
    expect(retryDelayMs(error, 2, POLICY, () => 0.5)).toBe(3_000);
    expect(retryDelayMs(error, 20, POLICY, () => 0)).toBe(15_000);
  });

  it("Retry-After가 있으면 지터 없이 그 값", () => {
    const limited = new LlmError("rate_limited", "429", { retryAfterMs: 2_500 });
    expect(retryDelayMs(limited, 3, POLICY, () => 0.9)).toBe(2_500);
  });
});
