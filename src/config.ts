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

/** 워커는 웹훅 비밀 값이 필요 없다. DB와 Redis만 읽는다. */
export function loadWorkerConfig(): Pick<Config, "databaseUrl" | "redisUrl"> {
  return {
    databaseUrl: required("DATABASE_URL"),
    redisUrl: required("REDIS_URL"),
  };
}
