import { describe, expect, it } from "vitest";
import { LlmError, type LlmRequest } from "./llm.js";
import { OpenAiLlmClient, parseRetryAfter } from "./llm-openai.js";

// 실제 OpenAI 클라이언트의 오류 분류·키 보호. 실제 API는 부르지 않고 가짜 fetch로 응답을 준다.

const TEST_KEY = "test-openai-key-0123456789"; // secret-scan: allow
const REQUEST: LlmRequest = {
  system: "system",
  user: "user",
  jsonSchema: { name: "x", schema: { type: "object" } },
};

interface Captured {
  url: string;
  init: RequestInit | undefined;
}

function clientWith(respond: () => Response | Promise<Response>): { client: OpenAiLlmClient; captured: Captured[] } {
  const captured: Captured[] = [];
  const fakeFetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    captured.push({ url: input instanceof Request ? input.url : input.toString(), init });
    return Promise.resolve(respond());
  };
  const client = new OpenAiLlmClient({ apiKey: TEST_KEY, model: "gpt-test", timeoutMs: 1_000, fetch: fakeFetch });
  return { client, captured };
}

function errorResponse(status: number, error: Record<string, unknown>, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json", ...headers } });
}

async function errorOf(promise: Promise<unknown>): Promise<LlmError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof LlmError) return err;
    throw err;
  }
  throw new Error("오류가 나지 않음");
}

describe("OpenAiLlmClient", () => {
  it("성공: 내용·모델·토큰 사용량, 키는 Authorization 헤더로만 보내고 URL에 없다", async () => {
    const { client, captured } = clientWith(
      () =>
        new Response(
          JSON.stringify({
            model: "gpt-test-2026",
            choices: [{ message: { content: '{"needsDeepAnalysis":false,"reason":"r"}' } }],
            usage: { prompt_tokens: 123, completion_tokens: 45 },
          }),
          { status: 200 },
        ),
    );

    await expect(client.complete(REQUEST)).resolves.toEqual({
      text: '{"needsDeepAnalysis":false,"reason":"r"}',
      model: "gpt-test-2026",
      inputTokens: 123,
      outputTokens: 45,
    });
    const [call] = captured;
    expect(call?.url).toBe("https://api.openai.com/v1/chat/completions");
    expect(call?.url).not.toContain(TEST_KEY);
    expect(new Headers(call?.init?.headers).get("authorization")).toBe(`Bearer ${TEST_KEY}`);
    const rawBody = call?.init?.body;
    if (typeof rawBody !== "string") throw new Error("요청 본문이 문자열이 아님");
    const body = JSON.parse(rawBody) as Record<string, unknown>;
    expect(body).toMatchObject({ model: "gpt-test", response_format: { type: "json_schema" } });
    expect(JSON.stringify(body)).not.toContain(TEST_KEY);
  });

  it.each([
    ["insufficient_quota"],
    ["project_spend_limit_exceeded"],
    ["organization_spend_limit_exceeded"],
    ["credit_balance_exhausted"],
  ])("429 + 한도·잔액 코드 %s → quota_exceeded (재시도 안 함)", async (code) => {
    const { client } = clientWith(() => errorResponse(429, { code, type: code, message: "quota" }));
    expect(await errorOf(client.complete(REQUEST))).toMatchObject({ kind: "quota_exceeded", status: 429, code });
  });

  it("429 일반 → rate_limited, Retry-After(초)를 ms로", async () => {
    const { client } = clientWith(() =>
      errorResponse(429, { code: "rate_limit_exceeded", message: "slow down" }, { "retry-after": "7" }),
    );
    expect(await errorOf(client.complete(REQUEST))).toMatchObject({ kind: "rate_limited", retryAfterMs: 7_000 });
  });

  it.each([
    [401, {}, "auth"],
    [403, {}, "auth"],
    [400, { code: "context_length_exceeded" }, "input_too_large"],
    [413, {}, "input_too_large"],
    [400, { code: "invalid_value" }, "bad_request"],
    [404, {}, "bad_request"],
    [408, {}, "timeout"],
    [500, {}, "server"],
    [503, {}, "server"],
    [529, {}, "server"],
  ] as const)("HTTP %i %j → %s", async (status, error, kind) => {
    const { client } = clientWith(() => errorResponse(status, { message: "m", ...error }));
    expect(await errorOf(client.complete(REQUEST))).toMatchObject({ kind, status });
  });

  it("오류 메시지에 키가 들어 있어도 가린다 (전체 키, sk- 형태 일부)", async () => {
    const { client } = clientWith(() =>
      errorResponse(401, { message: `Incorrect API key provided: ${TEST_KEY} or sk-abc***wxyz` }),
    );
    const error = await errorOf(client.complete(REQUEST));
    expect(error.message).not.toContain(TEST_KEY);
    expect(error.message).not.toContain("sk-abc");
    expect(error.message).toContain("[REDACTED]");
  });

  it("네트워크 오류 → network, 시간 초과 → timeout", async () => {
    const network = new OpenAiLlmClient({
      apiKey: TEST_KEY,
      model: "m",
      timeoutMs: 1_000,
      fetch: () => Promise.reject(new TypeError("fetch failed")),
    });
    expect(await errorOf(network.complete(REQUEST))).toMatchObject({ kind: "network" });

    const slow = new OpenAiLlmClient({
      apiKey: TEST_KEY,
      model: "m",
      timeoutMs: 1_000,
      fetch: () => Promise.reject(new DOMException("timed out", "TimeoutError")),
    });
    expect(await errorOf(slow.complete(REQUEST))).toMatchObject({ kind: "timeout" });
  });

  it("200인데 JSON이 아니거나 내용이 없으면 invalid_response", async () => {
    const notJson = clientWith(() => new Response("<html>", { status: 200 }));
    expect(await errorOf(notJson.client.complete(REQUEST))).toMatchObject({ kind: "invalid_response" });

    const empty = clientWith(() => new Response(JSON.stringify({ choices: [{ message: { content: null, refusal: "no" } }] })));
    expect(await errorOf(empty.client.complete(REQUEST))).toMatchObject({ kind: "invalid_response" });
  });
});

describe("parseRetryAfter", () => {
  it("retry-after-ms 우선, 그다음 retry-after(초 또는 HTTP 날짜), 형식이 틀리면 null", () => {
    expect(parseRetryAfter(new Headers({ "retry-after-ms": "1500", "retry-after": "9" }))).toBe(1_500);
    expect(parseRetryAfter(new Headers({ "retry-after": "2.5" }))).toBe(2_500);
    const now = Date.parse("2026-12-11T00:00:00Z");
    expect(parseRetryAfter(new Headers({ "retry-after": "Fri, 11 Dec 2026 00:00:03 GMT" }), now)).toBe(3_000);
    expect(parseRetryAfter(new Headers({ "retry-after": "soon" }))).toBeNull();
    expect(parseRetryAfter(new Headers())).toBeNull();
  });
});
