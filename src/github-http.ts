import {
  COMMIT_STATUS_CONTEXT,
  type CommitState,
  type GithubClient,
  type PullRequestRef,
} from "./github.js";
import { extractTarGz, TarballRejectedError, type ExtractLimits } from "./tarball.js";

// 실제 GitHub REST API 클라이언트. PIPELINE_MODE=real일 때만 쓴다(spec 7절).
// 토큰은 Authorization 헤더로만 보낸다. URL·로그·오류 메시지에는 넣지 않는다.
// 오류 메시지에 응답 본문 일부를 넣을 때도 토큰 문자열은 가린다(redact).

const API_BASE = "https://api.github.com";
const API_VERSION = "2022-11-28";
/** 커밋 상태 description 길이 상한 (GitHub 제한 140자) */
const MAX_STATUS_DESCRIPTION = 140;
/** 바뀐 파일 목록 API의 페이지 상한 (GitHub은 PR당 3,000개까지 돌려준다) */
const MAX_FILE_PAGES = 30;
/** tarball 리다이렉트 최대 횟수 (GitHub은 보통 1번: api.github.com → codeload.github.com) */
const MAX_REDIRECTS = 3;

export class GithubApiError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
    this.name = "GithubApiError";
  }
}

export interface HttpGithubClientOptions {
  token: string;
  tarballLimits: ExtractLimits;
  /** 테스트에서 가짜 응답을 주기 위한 옵션. 생략하면 전역 fetch */
  fetch?: typeof fetch;
  /** 생략하면 https://api.github.com */
  apiBase?: string;
}

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/;

export class HttpGithubClient implements GithubClient {
  private readonly token: string;
  private readonly limits: ExtractLimits;
  private readonly fetchImpl: typeof fetch;
  private readonly apiBase: string;

  constructor(options: HttpGithubClientOptions) {
    if (options.token === "") throw new Error("GitHub 토큰이 비어 있음");
    this.token = options.token;
    this.limits = options.tarballLimits;
    this.fetchImpl = options.fetch ?? fetch;
    this.apiBase = options.apiBase ?? API_BASE;
  }

  async getPullRequestHead(repo: string, prNumber: number): Promise<string> {
    const res = await this.request("GET", pullPath(repo, prNumber));
    const body = (await res.json()) as { head?: { sha?: unknown } };
    const sha = body.head?.sha;
    if (typeof sha !== "string" || !SHA_PATTERN.test(sha)) {
      throw new GithubApiError(`GET ${pullPath(repo, prNumber)}: 응답에 head SHA가 없음`, res.status);
    }
    return sha;
  }

  async getPullRequestDiff(repo: string, prNumber: number): Promise<string> {
    const res = await this.request("GET", pullPath(repo, prNumber), { accept: "application/vnd.github.diff" });
    return res.text();
  }

  async downloadSource(repo: string, sha: string, destDir: string): Promise<void> {
    assertSha(sha);
    const apiPath = `/repos/${checkedRepo(repo)}/tarball/${sha}`;
    // 302로 codeload.github.com에 넘어간다. 리다이렉트는 직접 따라가고, 넘어간 요청에는 토큰을 붙이지 않는다.
    let res = await this.request("GET", apiPath, { redirect: "manual" });
    let currentUrl = `${this.apiBase}${apiPath}`;
    for (let hops = 0; isRedirect(res.status); hops++) {
      await res.body?.cancel();
      if (hops >= MAX_REDIRECTS) {
        throw new GithubApiError(`GET ${apiPath}: 리다이렉트 횟수 상한 초과 (> ${String(MAX_REDIRECTS)})`, res.status);
      }
      currentUrl = redirectTarget(res, currentUrl, apiPath);
      res = await this.fetchWithoutAuth(currentUrl, apiPath);
    }

    const declared = Number(res.headers.get("content-length") ?? NaN);
    if (Number.isFinite(declared) && declared > this.limits.maxCompressedBytes) {
      await res.body?.cancel();
      throw new TarballRejectedError(
        `tarball 크기 상한 초과: ${String(declared)} > ${String(this.limits.maxCompressedBytes)}`,
      );
    }
    const gz = await readLimited(res, this.limits.maxCompressedBytes);
    await extractTarGz(gz, destDir, this.limits);
  }

  /**
   * 리다이렉트된 URL 요청. Authorization 헤더를 붙이지 않는다.
   * 리다이렉트 URL에는 임시 접근 토큰이 쿼리에 들어 있을 수 있으므로 오류 메시지에는 출처 호스트만 쓴다.
   */
  private async fetchWithoutAuth(url: string, apiPath: string): Promise<Response> {
    const where = `GET ${apiPath} → ${new URL(url).host}`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "GET",
        headers: { "User-Agent": "pr-pipeline" },
        redirect: "manual",
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new GithubApiError(`${where} 요청 실패: ${this.redact(reason)}`, null);
    }
    if (!res.ok && !isRedirect(res.status)) {
      await res.body?.cancel();
      throw new GithubApiError(`${where} 실패: HTTP ${String(res.status)}`, res.status);
    }
    return res;
  }

  async setCommitStatus(repo: string, sha: string, state: CommitState, description: string): Promise<void> {
    assertSha(sha);
    await this.request("POST", `/repos/${checkedRepo(repo)}/statuses/${sha}`, {
      body: {
        state,
        description: description.slice(0, MAX_STATUS_DESCRIPTION),
        context: COMMIT_STATUS_CONTEXT,
      },
    });
  }

  async listChangedFiles(pr: PullRequestRef): Promise<string[]> {
    const files: string[] = [];
    for (let page = 1; page <= MAX_FILE_PAGES; page++) {
      const res = await this.request("GET", `${pullPath(pr.repo, pr.prNumber)}/files?per_page=100&page=${String(page)}`);
      const body = (await res.json()) as { filename?: unknown }[];
      for (const file of body) {
        if (typeof file.filename === "string") files.push(file.filename);
      }
      if (body.length < 100) break;
    }
    return files;
  }

  /** 요청 1번. 2xx가 아니면 GithubApiError. 메시지에는 메서드·경로·상태 코드·응답 본문 앞부분(토큰 가림)만 */
  private async request(
    method: "GET" | "POST",
    apiPath: string,
    /** redirect: "manual"이면 3xx를 오류로 보지 않고 그대로 돌려준다(따라가기는 부르는 쪽 책임) */
    options: { accept?: string; body?: unknown; redirect?: "manual" } = {},
  ): Promise<Response> {
    const headers: Record<string, string> = {
      Accept: options.accept ?? "application/vnd.github+json",
      Authorization: `Bearer ${this.token}`,
      "X-GitHub-Api-Version": API_VERSION,
      "User-Agent": "pr-pipeline",
    };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";

    let res: Response;
    try {
      const init: RequestInit = { method, headers, redirect: options.redirect ?? "follow" };
      if (options.body !== undefined) init.body = JSON.stringify(options.body);
      res = await this.fetchImpl(`${this.apiBase}${apiPath}`, init);
    } catch (err) {
      // 네트워크 오류 원문은 그대로 싣지 않는다(가린 메시지만)
      const reason = err instanceof Error ? err.message : String(err);
      throw new GithubApiError(`${method} ${apiPath} 요청 실패: ${this.redact(reason)}`, null);
    }
    if (!res.ok && !(options.redirect === "manual" && isRedirect(res.status))) {
      const text = await res.text().catch(() => "");
      throw new GithubApiError(
        `${method} ${apiPath} 실패: HTTP ${String(res.status)} ${this.redact(text.slice(0, 200))}`,
        res.status,
      );
    }
    return res;
  }

  private redact(text: string): string {
    return text.split(this.token).join("[REDACTED]");
  }
}

function checkedRepo(repo: string): string {
  if (!REPO_PATTERN.test(repo)) throw new Error(`저장소 이름 형식이 아님: ${repo}`);
  return repo;
}

function pullPath(repo: string, prNumber: number): string {
  if (!Number.isInteger(prNumber) || prNumber <= 0) throw new Error(`PR 번호가 아님: ${String(prNumber)}`);
  return `/repos/${checkedRepo(repo)}/pulls/${String(prNumber)}`;
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/** Location을 현재 URL 기준으로 풀고 https만 허용한다. 오류 메시지에는 URL 전체를 쓰지 않는다 */
function redirectTarget(res: Response, currentUrl: string, apiPath: string): string {
  const location = res.headers.get("location");
  if (location === null || location === "") {
    throw new GithubApiError(`GET ${apiPath}: 리다이렉트에 Location이 없음`, res.status);
  }
  let next: URL;
  try {
    next = new URL(location, currentUrl);
  } catch {
    throw new GithubApiError(`GET ${apiPath}: 리다이렉트 Location이 URL이 아님`, res.status);
  }
  if (next.protocol !== "https:") {
    throw new GithubApiError(`GET ${apiPath}: https가 아닌 리다이렉트 거부 (${next.protocol})`, res.status);
  }
  return next.toString();
}

function assertSha(sha: string): void {
  if (!SHA_PATTERN.test(sha)) throw new Error(`커밋 SHA 형식이 아님: ${sha}`);
}

/** 응답 본문을 최대 maxBytes까지 읽는다. 넘으면 읽기를 멈추고 거부 */
async function readLimited(res: Response, maxBytes: number): Promise<Buffer> {
  if (res.body === null) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  const reader: ReadableStreamDefaultReader<Uint8Array> = res.body.getReader();
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    const value = chunk.value;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new TarballRejectedError(`tarball 크기 상한 초과: > ${String(maxBytes)}`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}
