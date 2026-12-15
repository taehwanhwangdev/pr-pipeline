// 환경 변수 읽기. 값 검증은 기능 단위에서 필요한 항목이 생길 때 추가한다.
function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`환경 변수 ${name}이(가) 없습니다`);
  }
  return value;
}

function optional(name: string, fallback: string): string {
  const value = process.env[name];
  return value === undefined || value === "" ? fallback : value;
}

/** 양의 정수 환경 변수. 없으면 fallback, 형식이 틀리면 시작할 때 실패한다. */
function positiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`환경 변수 ${name}은(는) 양의 정수여야 합니다: ${raw}`);
  }
  return value;
}

export interface Config {
  port: number;
  databaseUrl: string;
  redisUrl: string;
  /** GitHub 웹훅 서명(X-Hub-Signature-256) 검증용 비밀 값 */
  webhookSecret: string;
  /** 웹훅 요청 본문 크기 상한 (express.raw limit 형식: "1mb", "512kb", 바이트 수) [임시] */
  webhookBodyLimit: string;
  /** 처리를 허용할 GitHub 계정(소문자). sender와 PR 작성자가 둘 다 들어 있어야 한다 */
  allowedGithubLogins: ReadonlySet<string>;
  /** 웹훅 수신 때 큐 등록을 기다리는 상한(ms) [임시]. 넘으면 로그만 남기고 202, 작업은 대기로 남는다 */
  enqueueTimeoutMs: number;
}

/** "me, Other" → {"me", "other"}. GitHub 로그인은 대소문자를 구분하지 않으므로 소문자로 맞춘다. */
export function parseAllowedLogins(raw: string): ReadonlySet<string> {
  return new Set(
    raw
      .split(",")
      .map((login) => login.trim().toLowerCase())
      .filter((login) => login !== ""),
  );
}

export function loadConfig(): Config {
  return {
    port: Number(process.env.PORT ?? 3000),
    databaseUrl: required("DATABASE_URL"),
    redisUrl: required("REDIS_URL"),
    webhookSecret: required("GITHUB_WEBHOOK_SECRET"),
    webhookBodyLimit: optional("WEBHOOK_BODY_LIMIT", "1mb"),
    allowedGithubLogins: parseAllowedLogins(optional("ALLOWED_GITHUB_LOGINS", "")),
    enqueueTimeoutMs: positiveInt("ENQUEUE_TIMEOUT_MS", 2_000),
  };
}

/** DB와 큐만 쓰는 명령(requeue CLI 등)의 설정 */
export type QueueClientConfig = Pick<Config, "databaseUrl" | "redisUrl">;

export function loadQueueClientConfig(): QueueClientConfig {
  return {
    databaseUrl: required("DATABASE_URL"),
    redisUrl: required("REDIS_URL"),
  };
}

/** 재조정 작업 설정 (spec 3절). 전부 [임시], 시도 기록의 실제 소요 시간을 보고 조정한다 */
export interface ReconcileConfig extends QueueClientConfig {
  /** 처리 중 상태로 이보다 오래 머문 작업은 실패(시간 초과) 처리 */
  stuckRunTimeoutMs: number;
  /** 워커 프로세스에서 재조정 작업을 돌리는 주기 */
  reconcileIntervalMs: number;
  /** 대기 상태로 이보다 오래 머문 작업은 큐에 다시 등록 */
  reconcileQueuedAgeMs: number;
}

export function loadReconcileConfig(): ReconcileConfig {
  return {
    ...loadQueueClientConfig(),
    stuckRunTimeoutMs: positiveInt("STUCK_RUN_TIMEOUT_MS", 600_000),
    reconcileIntervalMs: positiveInt("RECONCILE_INTERVAL_MS", 60_000),
    reconcileQueuedAgeMs: positiveInt("RECONCILE_QUEUED_AGE_MS", 60_000),
  };
}

/** 가짜 모드가 기본값. 실제 모드는 PIPELINE_MODE=real로만 켠다 (spec 7절) */
export type PipelineMode = "fake" | "real";

export function loadPipelineMode(): PipelineMode {
  const raw = optional("PIPELINE_MODE", "fake");
  if (raw !== "fake" && raw !== "real") {
    throw new Error(`환경 변수 PIPELINE_MODE는 fake 또는 real이어야 합니다: ${raw}`);
  }
  return raw;
}

/** 실제 GitHub 클라이언트 설정. 토큰 값은 로그·오류 메시지에 쓰지 않는다 */
export interface GithubConfig {
  token: string;
  tarballLimits: {
    /** 받는 tarball(압축) 크기 상한 [임시] */
    maxCompressedBytes: number;
    /** 푼 tar 크기 상한 [임시] (압축 폭탄 방지) */
    maxUnpackedBytes: number;
  };
}

export function loadGithubConfig(): GithubConfig {
  return {
    token: required("GITHUB_TOKEN"),
    tarballLimits: {
      maxCompressedBytes: positiveInt("GITHUB_TARBALL_MAX_BYTES", 50 * 1024 * 1024),
      maxUnpackedBytes: positiveInt("GITHUB_TARBALL_MAX_UNPACKED_BYTES", 200 * 1024 * 1024),
    },
  };
}

/** 실제 OpenAI 클라이언트 설정. 키 값은 로그·오류 메시지·출력에 쓰지 않는다 */
export interface OpenAiConfig {
  apiKey: string;
  /** 경량 분류 모델 [임시] */
  lightModel: string;
  /** 고성능 분석 모델 [임시] */
  deepModel: string;
  /** LLM 호출 1번의 제한 시간(ms) [임시]. 넘으면 시간 초과(재시도 대상) */
  timeoutMs: number;
}

export function loadOpenAiConfig(): OpenAiConfig {
  return {
    apiKey: required("OPENAI_API_KEY"),
    lightModel: optional("OPENAI_LIGHT_MODEL", "gpt-5.4-mini"),
    deepModel: optional("OPENAI_DEEP_MODEL", "gpt-6.2-sol"),
    timeoutMs: positiveInt("LLM_TIMEOUT_MS", 30_000),
  };
}

/** 분류 단계 설정 (spec 4절). 숫자는 전부 [임시] */
export interface LlmConfig {
  /** diff가 이보다 크면(바이트) LLM 없이 "diff가 커서 분석 생략" */
  diffMaxBytes: number;
  /** 하루(DB now() 기준) LLM 호출 수 상한. 닿으면 "일일 호출 상한으로 분석 생략" */
  dailyCallLimit: number;
  /** LLM 재시도 최대 횟수 (첫 호출 제외) */
  maxRetries: number;
  /** 고성능 분석의 영향 파일 최대 개수 (거른 뒤) */
  impactedFilesMax: number;
  /** 실제 모드일 때만 있다 */
  openai: OpenAiConfig | null;
}

export function loadLlmConfig(pipelineMode: PipelineMode): LlmConfig {
  return {
    diffMaxBytes: positiveInt("DIFF_MAX_BYTES", 200 * 1024),
    dailyCallLimit: positiveInt("LLM_DAILY_CALL_LIMIT", 100),
    maxRetries: positiveInt("LLM_MAX_RETRIES", 3),
    impactedFilesMax: positiveInt("IMPACTED_FILES_MAX", 10),
    openai: pipelineMode === "real" ? loadOpenAiConfig() : null,
  };
}

/**
 * 가짜 GitHub의 PR별 바뀐 파일 (가짜 모드 데모용, npm run demo가 넘긴다).
 * 형식: {"owner/repo#1": ["src/math.ts"], ...} JSON. 비어 있으면 빈 맵(모든 PR이 가짜 기본값)
 */
export function parseFakeChangedFiles(raw: string): ReadonlyMap<string, { repo: string; prNumber: number; files: string[] }> {
  const result = new Map<string, { repo: string; prNumber: number; files: string[] }>();
  if (raw.trim() === "") return result;
  const fail = (reason: string): never => {
    throw new Error(`환경 변수 FAKE_GITHUB_CHANGED_FILES 형식 오류: ${reason}`);
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fail("JSON이 아님");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return fail("객체가 아님");
  for (const [key, files] of Object.entries(parsed)) {
    const match = /^(.+)#(\d+)$/.exec(key);
    if (match?.[1] === undefined || match[2] === undefined) return fail(`키는 "저장소#PR번호": ${key}`);
    if (!Array.isArray(files) || !files.every((file): file is string => typeof file === "string")) {
      return fail(`${key}의 값은 문자열 배열이어야 함`);
    }
    result.set(key, { repo: match[1], prNumber: Number(match[2]), files });
  }
  return result;
}

export interface WorkerConfig extends ReconcileConfig {
  /** 테스트 실행 제한 시간(ms) [임시]. 넘으면 테스트 프로세스를 종료하고 시간 초과로 기록한다 (spec 5절) */
  testRunTimeoutMs: number;
  pipelineMode: PipelineMode;
  /** 실제 모드일 때만 있다 */
  github: GithubConfig | null;
  llm: LlmConfig;
  /** 실제 모드일 때만 있다 */
  slack: SlackConfig | null;
  /** 가짜 모드에서만 쓴다: 가짜 GitHub의 PR별 바뀐 파일 (FAKE_GITHUB_CHANGED_FILES) */
  fakeChangedFiles: ReturnType<typeof parseFakeChangedFiles>;
}

/** 워커는 웹훅 비밀 값이 필요 없다. DB·Redis와 워커 단계·재조정 작업·GitHub·LLM·Slack 설정만 읽는다. */
export function loadWorkerConfig(): WorkerConfig {
  const pipelineMode = loadPipelineMode();
  return {
    ...loadReconcileConfig(),
    testRunTimeoutMs: positiveInt("TEST_RUN_TIMEOUT_MS", 120_000),
    pipelineMode,
    github: pipelineMode === "real" ? loadGithubConfig() : null,
    llm: loadLlmConfig(pipelineMode),
    slack: pipelineMode === "real" ? loadSlackConfig() : null,
    fakeChangedFiles: parseFakeChangedFiles(pipelineMode === "fake" ? optional("FAKE_GITHUB_CHANGED_FILES", "") : ""),
  };
}

/** "U1, U2" → {"U1", "U2"}. Slack 사용자 ID는 대문자라 대소문자를 그대로 둔다 */
export function parseSlackUserIds(raw: string): ReadonlySet<string> {
  return new Set(
    raw
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id !== ""),
  );
}

/** Slack 승인 (spec 6절). 토큰 값은 로그·오류 메시지·출력에 쓰지 않는다 */
export interface SlackConfig {
  /** Socket Mode 연결용 앱 전용 토큰(xapp-) */
  appToken: string;
  /** 메시지 전송용 봇 토큰(xoxb-) */
  botToken: string;
  /** 승인 요청을 보낼 채널 ID */
  approvalChannelId: string;
  /** 버튼을 누를 수 있는 Slack 사용자 ID. 비우면 아무도 승인·거절할 수 없다 */
  allowedUserIds: ReadonlySet<string>;
}

export function loadSlackConfig(): SlackConfig {
  return {
    appToken: required("SLACK_APP_TOKEN"),
    botToken: required("SLACK_BOT_TOKEN"),
    approvalChannelId: required("SLACK_APPROVAL_CHANNEL_ID"),
    allowedUserIds: parseSlackUserIds(optional("SLACK_ALLOWED_USER_IDS", "")),
  };
}

/** 터미널 승인(npm run approve·reject) 설정: DB + 커밋 상태용 GitHub(실제 모드일 때만) */
export interface ApprovalCliConfig {
  databaseUrl: string;
  pipelineMode: PipelineMode;
  github: GithubConfig | null;
}

export function loadApprovalCliConfig(): ApprovalCliConfig {
  const pipelineMode = loadPipelineMode();
  return {
    databaseUrl: required("DATABASE_URL"),
    pipelineMode,
    github: pipelineMode === "real" ? loadGithubConfig() : null,
  };
}

/**
 * 실제 모드(PIPELINE_MODE=real)로 서버·워커를 켤 때 비어 있으면 안 되는 환경 변수 (npm run preflight).
 * ALLOWED_GITHUB_LOGINS·SLACK_ALLOWED_USER_IDS는 비어도 시작은 되지만 모든 처리·버튼이 막히므로 함께 확인한다.
 */
export const REAL_MODE_REQUIRED_ENV = [
  "DATABASE_URL",
  "REDIS_URL",
  "GITHUB_WEBHOOK_SECRET",
  "ALLOWED_GITHUB_LOGINS",
  "GITHUB_TOKEN",
  "OPENAI_API_KEY",
  "SLACK_APP_TOKEN",
  "SLACK_BOT_TOKEN",
  "SLACK_APPROVAL_CHANNEL_ID",
  "SLACK_ALLOWED_USER_IDS",
] as const;

/** 비어 있는 환경 변수 이름만 돌려준다. 값은 돌려주지 않는다 */
export function missingEnv(names: readonly string[]): string[] {
  return names.filter((name) => {
    const value = process.env[name];
    return value === undefined || value.trim() === "";
  });
}
