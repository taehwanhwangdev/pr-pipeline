// LLM 연동 (spec 4절). 인터페이스 + 가짜 구현. 실제 구현은 llm-openai.ts.
// 가짜가 기본값이고, 실제 구현은 PIPELINE_MODE=real일 때만 쓴다(spec 7절).

/** 출력 형식을 강제할 JSON 스키마 (OpenAI Structured Outputs의 json_schema) */
export interface LlmJsonSchema {
  name: string;
  schema: Record<string, unknown>;
}

export interface LlmRequest {
  system: string;
  user: string;
  jsonSchema: LlmJsonSchema;
}

export interface LlmResponse {
  /** 모델이 낸 텍스트 그대로. 검증은 부르는 쪽 책임 */
  text: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
}

export interface LlmClient {
  /** 시도 기록 model 칸에 쓰는 이름 */
  readonly model: string;
  /** 요청 1번. 실패하면 LlmError를 던진다 */
  complete(request: LlmRequest): Promise<LlmResponse>;
}

/**
 * spec 4절 재시도 표의 분류.
 * 재시도 함: timeout, network, rate_limited(429), server(5xx·과부하), invalid_response(응답 형식 오류, 1회만)
 * 재시도 안 함: bad_request(400), auth(401·403), input_too_large(입력 초과), quota_exceeded(사용·결제 한도 초과)
 */
export type LlmErrorKind =
  | "timeout"
  | "network"
  | "rate_limited"
  | "server"
  | "invalid_response"
  | "bad_request"
  | "auth"
  | "input_too_large"
  | "quota_exceeded";

const RETRYABLE_KINDS: ReadonlySet<LlmErrorKind> = new Set([
  "timeout",
  "network",
  "rate_limited",
  "server",
  "invalid_response",
]);

export function isRetryableLlmError(kind: LlmErrorKind): boolean {
  return RETRYABLE_KINDS.has(kind);
}

/** 메시지에는 API 키를 넣지 않는다(실제 구현이 가린 뒤에 만든다) */
export class LlmError extends Error {
  readonly kind: LlmErrorKind;
  readonly status: number | null;
  /** 제공자 오류 코드 (예: insufficient_quota) */
  readonly code: string | null;
  /** 서버가 알려 준 대기 시간(Retry-After). 없으면 null */
  readonly retryAfterMs: number | null;

  constructor(
    kind: LlmErrorKind,
    message: string,
    options: { status?: number | null; code?: string | null; retryAfterMs?: number | null } = {},
  ) {
    super(message);
    this.name = "LlmError";
    this.kind = kind;
    this.status = options.status ?? null;
    this.code = options.code ?? null;
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

export const FAKE_LLM_MODEL = "fake-light";
/** 가짜 고성능 모델 이름 (시도 기록 model 칸) */
export const FAKE_DEEP_LLM_MODEL = "fake-deep";

/** 가짜 응답 한 번: 텍스트(모델 출력) 또는 던질 오류 */
export type FakeLlmStep = { text: string; inputTokens?: number; outputTokens?: number } | LlmError;

/**
 * 가짜 LLM: script()로 정해 둔 응답을 차례로 돌려주고, 다 쓰면 기본 응답을 돌려준다.
 * 기본 응답: { needsDeepAnalysis: false, reason: "가짜 분류" } (= 가짜 분류기와 같은 "고성능 분석 불필요").
 * 요청은 calls에 기록한다. 고성능 모델 흉내는 기본 응답과 모델 이름을 바꿔서 만든다.
 */
export class FakeLlmClient implements LlmClient {
  readonly calls: LlmRequest[] = [];
  private readonly steps: FakeLlmStep[] = [];

  constructor(
    private readonly defaultText: string = JSON.stringify({ needsDeepAnalysis: false, reason: "가짜 분류" }),
    readonly model: string = FAKE_LLM_MODEL,
  ) {}

  script(...steps: FakeLlmStep[]): this {
    this.steps.push(...steps);
    return this;
  }

  complete(request: LlmRequest): Promise<LlmResponse> {
    this.calls.push(request);
    const step = this.steps.shift() ?? { text: this.defaultText };
    if (step instanceof LlmError) return Promise.reject(step);
    return Promise.resolve({
      text: step.text,
      model: this.model,
      inputTokens: step.inputTokens ?? 100,
      outputTokens: step.outputTokens ?? 20,
    });
  }
}
