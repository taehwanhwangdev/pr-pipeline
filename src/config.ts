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

export interface WorkerConfig extends ReconcileConfig {
  /** 테스트 실행 제한 시간(ms) [임시]. 넘으면 테스트 프로세스를 종료하고 시간 초과로 기록한다 (spec 5절) */
  testRunTimeoutMs: number;
  pipelineMode: PipelineMode;
  /** 실제 모드일 때만 있다 */
  github: GithubConfig | null;
}

/** 워커는 웹훅 비밀 값이 필요 없다. DB·Redis와 워커 단계·재조정 작업·GitHub 설정만 읽는다. */
export function loadWorkerConfig(): WorkerConfig {
  const pipelineMode = loadPipelineMode();
  return {
    ...loadReconcileConfig(),
    testRunTimeoutMs: positiveInt("TEST_RUN_TIMEOUT_MS", 120_000),
    pipelineMode,
    github: pipelineMode === "real" ? loadGithubConfig() : null,
  };
}
