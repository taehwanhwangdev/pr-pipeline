import { LlmError, type LlmClient, type LlmRequest, type LlmResponse } from "./llm.js";

// 실제 OpenAI 클라이언트 (Chat Completions + Structured Outputs). PIPELINE_MODE=real일 때와 npm run llm:check에서만 쓴다.
// API 키는 Authorization 헤더로만 보낸다. URL·로그·오류 메시지에는 넣지 않고, 응답 본문을 실을 때도 가린다.
// 오류는 spec 4절 재시도 표에 맞춰 LlmError 종류로 나눈다(재시도 판단은 services/llm-retry.ts).

const API_BASE = "https://api.openai.com/v1";
/** 출력 토큰 상한 [임시]. 분류 출력은 짧다. 추론 토큰도 여기에 포함된다 */
const MAX_COMPLETION_TOKENS = 2_000;
/** 오류 메시지에 싣는 응답 본문 길이 */
const MAX_ERROR_TEXT = 200;

/**
 * 429지만 기다려도 풀리지 않는 사용·결제 한도 코드 → 재시도 안 함.
 * OpenAI가 실제로 쓰는 값(insufficient_quota 등)과 다른 제공자 이름까지 함께 둔다.
 */
export const QUOTA_ERROR_CODES: ReadonlySet<string> = new Set([
  "insufficient_quota",
  "project_spend_limit_exceeded",
  "organization_spend_limit_exceeded",
  "credit_balance_exhausted",
]);

/** 400이지만 입력이 너무 커서 생긴 오류 코드 → input_too_large */
const INPUT_TOO_LARGE_CODES: ReadonlySet<string> = new Set(["context_length_exceeded", "string_above_max_length"]);

/** OpenAI가 오류 메시지에 가린 형태로 키 일부를 싣는 경우까지 지운다 */
const KEY_LIKE_PATTERN = /\bsk-[A-Za-z0-9_*-]{4,}/g;

export interface OpenAiLlmClientOptions {
  apiKey: string;
  model: string;
  timeoutMs: number;
  /** 테스트에서 가짜 응답을 주기 위한 옵션. 생략하면 전역 fetch */
  fetch?: typeof fetch;
  /** 생략하면 https://api.openai.com/v1 */
  apiBase?: string;
}

export class OpenAiLlmClient implements LlmClient {
  readonly model: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly apiBase: string;

  constructor(options: OpenAiLlmClientOptions) {
    if (options.apiKey === "") throw new Error("OpenAI API 키가 비어 있음");
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.timeoutMs = options.timeoutMs;
    this.fetchImpl = options.fetch ?? fetch;
    this.apiBase = options.apiBase ?? API_BASE;
  }

  async complete(request: LlmRequest): Promise<LlmResponse> {
    const body = {
      model: this.model,
      messages: [
        { role: "system", content: request.system },
        { role: "user", content: request.user },
      ],
      response_format: {
        type: "json_schema",
        json_schema: { name: request.jsonSchema.name, strict: true, schema: request.jsonSchema.schema },
      },
      max_completion_tokens: MAX_COMPLETION_TOKENS,
    };

    let res: Response;
    let text: string;
    try {
      // 제한 시간은 응답 본문을 다 읽을 때까지 적용된다
      res = await this.fetchImpl(`${this.apiBase}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      text = await res.text();
    } catch (err) {
      throw this.transportError(err);
    }

    if (!res.ok) throw this.httpError(res, text);
    return this.parseCompletion(text);
  }

  private transportError(err: unknown): LlmError {
    const name = err instanceof Error ? err.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      return new LlmError("timeout", `OpenAI 요청 시간 초과 (${String(this.timeoutMs)}ms)`);
    }
    const reason = err instanceof Error ? err.message : String(err);
    return new LlmError("network", `OpenAI 요청 실패: ${this.redact(reason)}`);
  }

  private httpError(res: Response, text: string): LlmError {
    const status = res.status;
    const { code, type, message } = parseErrorBody(text);
    const shown = this.redact((message ?? text).slice(0, MAX_ERROR_TEXT));
    const label = `OpenAI HTTP ${String(status)}${code !== null ? ` (${code})` : ""}: ${shown}`;
    const options = { status, code: code ?? type, retryAfterMs: parseRetryAfter(res.headers) };

    if (status === 429) {
      const quota = (code !== null && QUOTA_ERROR_CODES.has(code)) || (type !== null && QUOTA_ERROR_CODES.has(type));
      return new LlmError(quota ? "quota_exceeded" : "rate_limited", label, options);
    }
    if (status === 401 || status === 403) return new LlmError("auth", label, options);
    if (status === 413 || (code !== null && INPUT_TOO_LARGE_CODES.has(code))) {
      return new LlmError("input_too_large", label, options);
    }
    if (status === 408) return new LlmError("timeout", label, options);
    // 5xx와 과부하(529 등 비표준 코드 포함)
    if (status >= 500) return new LlmError("server", label, options);
    return new LlmError("bad_request", label, options);
  }

  private parseCompletion(text: string): LlmResponse {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new LlmError("invalid_response", "OpenAI 응답이 JSON이 아님");
    }
    const body = json as {
      model?: unknown;
      choices?: { message?: { content?: unknown; refusal?: unknown } }[];
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
    };
    const message = body.choices?.[0]?.message;
    const content = message?.content;
    if (typeof content !== "string" || content === "") {
      const refusal = typeof message?.refusal === "string" ? `: 거부 ${message.refusal.slice(0, MAX_ERROR_TEXT)}` : "";
      throw new LlmError("invalid_response", `OpenAI 응답에 내용이 없음${refusal}`);
    }
    return {
      text: content,
      model: typeof body.model === "string" ? body.model : this.model,
      inputTokens: toTokenCount(body.usage?.prompt_tokens),
      outputTokens: toTokenCount(body.usage?.completion_tokens),
    };
  }

  private redact(text: string): string {
    return text.split(this.apiKey).join("[REDACTED]").replace(KEY_LIKE_PATTERN, "[REDACTED]");
  }
}

function parseErrorBody(text: string): { code: string | null; type: string | null; message: string | null } {
  try {
    const body = JSON.parse(text) as { error?: { code?: unknown; type?: unknown; message?: unknown } };
    const error = body.error;
    return {
      code: typeof error?.code === "string" ? error.code : null,
      type: typeof error?.type === "string" ? error.type : null,
      message: typeof error?.message === "string" ? error.message : null,
    };
  } catch {
    return { code: null, type: null, message: null };
  }
}

/** retry-after-ms(밀리초) → retry-after(초 또는 HTTP 날짜). 없거나 형식이 틀리면 null */
export function parseRetryAfter(headers: Headers, nowMs: number = Date.now()): number | null {
  const ms = headers.get("retry-after-ms");
  if (ms !== null && ms.trim() !== "") {
    const value = Number(ms);
    if (Number.isFinite(value) && value >= 0) return Math.ceil(value);
  }
  const raw = headers.get("retry-after");
  if (raw === null || raw.trim() === "") return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return seconds >= 0 ? Math.ceil(seconds * 1000) : null;
  const date = Date.parse(raw);
  if (Number.isNaN(date)) return null;
  return Math.max(0, date - nowMs);
}

function toTokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}
