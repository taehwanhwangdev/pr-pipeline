// 실제 모드 사전 점검 (npm run preflight). 외부 API를 읽기 전용으로 1번씩 불러 성공/실패만 돌려준다.
// 토큰·키는 Authorization 헤더로만 보낸다. 결과의 detail에는 HTTP 상태·오류 종류만 넣고 값·응답 본문은 넣지 않는다.

const GITHUB_API = "https://api.github.com";
const OPENAI_API = "https://api.openai.com/v1";
const SLACK_API = "https://slack.com/api";
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export interface CheckResult {
  name: string;
  ok: boolean;
  /** 실패 이유 (HTTP 상태·오류 종류). 비밀 값·응답 본문은 넣지 않는다 */
  detail?: string;
}

export interface PreflightOptions {
  timeoutMs: number;
  /** 테스트에서 가짜 응답을 주기 위한 옵션. 생략하면 전역 fetch */
  fetch?: typeof fetch;
}

type Fetch = typeof fetch;

async function run(name: string, check: () => Promise<string | null>): Promise<CheckResult> {
  try {
    const failure = await check();
    return failure === null ? { name, ok: true } : { name, ok: false, detail: failure };
  } catch (err) {
    // 오류 메시지·원본 객체는 싣지 않는다 (요청 정보가 섞일 수 있음). 종류만 남긴다
    const kind = err instanceof Error && err.name === "TimeoutError" ? "시간 초과" : "연결 실패";
    return { name, ok: false, detail: kind };
  }
}

/** GitHub 토큰으로 샘플 저장소 조회 (GET /repos/{owner}/{repo}) */
export function checkGithubRepo(token: string, repo: string, options: PreflightOptions): Promise<CheckResult> {
  const fetchImpl: Fetch = options.fetch ?? fetch;
  return run("GitHub 샘플 저장소 조회", async () => {
    if (!REPO_PATTERN.test(repo) || repo.split("/").some((part) => part === "." || part === "..")) {
      return "저장소 이름 형식이 owner/repo가 아님";
    }
    const res = await fetchImpl(`${GITHUB_API}/repos/${repo}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    await res.body?.cancel();
    return res.ok ? null : `HTTP ${String(res.status)}`;
  });
}

/** OpenAI 모델 목록 조회 (GET /models). 설정한 모델이 목록에 없으면 실패 */
export function checkOpenAiModels(
  apiKey: string,
  requiredModels: readonly string[],
  options: PreflightOptions,
): Promise<CheckResult> {
  const fetchImpl: Fetch = options.fetch ?? fetch;
  return run("OpenAI 모델 목록 조회", async () => {
    const res = await fetchImpl(`${OPENAI_API}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return `HTTP ${String(res.status)}`;
    }
    const body = (await res.json()) as { data?: unknown };
    const ids = new Set(
      Array.isArray(body.data)
        ? body.data.map((model: unknown) =>
            typeof model === "object" && model !== null && "id" in model ? String(model.id) : "",
          )
        : [],
    );
    // 모델 이름은 비밀 값이 아니라 그대로 보여 준다
    const missing = requiredModels.filter((model) => !ids.has(model));
    return missing.length === 0 ? null : `목록에 없는 모델: ${missing.join(", ")}`;
  });
}

/** Slack 봇 토큰으로 auth.test. HTTP 200이어도 ok:false면 실패 (error 코드만 싣는다) */
export function checkSlackAuth(botToken: string, options: PreflightOptions): Promise<CheckResult> {
  const fetchImpl: Fetch = options.fetch ?? fetch;
  return run("Slack auth.test", async () => {
    const res = await fetchImpl(`${SLACK_API}/auth.test`, {
      method: "POST",
      headers: { Authorization: `Bearer ${botToken}` },
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return `HTTP ${String(res.status)}`;
    }
    const body = (await res.json()) as { ok?: unknown; error?: unknown };
    if (body.ok === true) return null;
    return typeof body.error === "string" && /^[a-z_]+$/.test(body.error) ? body.error : "ok가 false";
  });
}

/**
 * 저장소 소유자(owner/repo의 owner)가 ALLOWED_GITHUB_LOGINS에 들어 있는지. 네트워크 호출 없음.
 * 결과에는 "포함됨/안 됨"만 싣고 소유자 이름·허용 목록 값은 싣지 않는다.
 * (예시값이 남아 있으면 실제 연결에서 sender·PR 작성자가 걸러져 blocked_filter가 난다)
 */
export function checkOwnerAllowed(repo: string, allowedLogins: ReadonlySet<string>): CheckResult {
  const name = "ALLOWED_GITHUB_LOGINS에 저장소 소유자";
  const owner = repo.split("/")[0] ?? "";
  if (!REPO_PATTERN.test(repo) || owner === "") {
    return { name, ok: false, detail: "저장소 이름 형식이 owner/repo가 아님" };
  }
  // GitHub 로그인은 대소문자를 구분하지 않는다. 허용 목록은 parseAllowedLogins가 소문자로 맞춘 값
  return allowedLogins.has(owner.toLowerCase())
    ? { name, ok: true, detail: "소유자 포함됨" }
    : { name, ok: false, detail: "소유자 포함 안 됨" };
}

export function formatResult(result: CheckResult): string {
  const mark = result.ok ? "성공" : "실패";
  return result.detail === undefined ? `[${mark}] ${result.name}` : `[${mark}] ${result.name} (${result.detail})`;
}
