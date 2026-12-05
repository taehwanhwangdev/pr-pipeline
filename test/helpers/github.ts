import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

// 웹훅 테스트 헬퍼. 서명은 운영 코드(verifySignature)를 쓰지 않고 여기서 따로 계산한다.

export const TEST_SECRET = "test-webhook-secret"; // secret-scan: allow
export const ALLOWED_LOGIN = "me";
export const STRANGER_LOGIN = "stranger";

export function sign(body: string | Buffer, secret: string = TEST_SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

export function loadFixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8"));
}

export function sha(char: string): string {
  return char.repeat(40);
}

/** 테스트마다 다른 저장소 이름: 같은 테스트 DB를 쓰는 다른 테스트와 겹치지 않게 한다. */
export function uniqueRepo(): string {
  return `me/sample-${randomUUID().slice(0, 8)}`;
}

interface Account {
  login: string;
}
interface RepoRef {
  full_name: string;
}
interface PullRequestFixture {
  action: string;
  number: number;
  pull_request: {
    number: number;
    user: Account;
    head: { sha: string; repo: RepoRef | null };
    base: { repo: RepoRef };
  };
  repository: RepoRef;
  sender: Account;
}

export interface PullRequestOptions {
  repo: string;
  headSha: string;
  prNumber?: number;
  action?: string;
  sender?: string;
  author?: string;
  /** head 저장소: 문자열이면 그 이름, null이면 지워진 fork. 생략하면 repo와 같음 */
  headRepo?: string | null;
}

/** test/fixtures/pull_request.opened.json을 바탕으로 필요한 칸만 바꾼 본문 */
export function pullRequestPayload(options: PullRequestOptions): PullRequestFixture {
  const payload = structuredClone(loadFixture("pull_request.opened.json")) as PullRequestFixture;
  const prNumber = options.prNumber ?? 1;
  const headRepo = options.headRepo === undefined ? options.repo : options.headRepo;

  payload.action = options.action ?? "opened";
  payload.number = prNumber;
  payload.pull_request.number = prNumber;
  payload.pull_request.user.login = options.author ?? ALLOWED_LOGIN;
  payload.pull_request.head.sha = options.headSha;
  payload.pull_request.head.repo = headRepo === null ? null : { ...payload.pull_request.base.repo, full_name: headRepo };
  payload.pull_request.base.repo.full_name = options.repo;
  payload.repository.full_name = options.repo;
  payload.sender.login = options.sender ?? ALLOWED_LOGIN;
  return payload;
}

export interface SendOptions {
  event?: string;
  deliveryId?: string;
  /** 생략하면 TEST_SECRET으로 서명. null이면 서명 헤더를 보내지 않음 */
  signature?: string | null;
}

/** 본문(객체면 JSON 직렬화)을 서명해서 POST /webhooks/github */
export async function sendWebhook(
  baseUrl: string,
  body: unknown,
  options: SendOptions = {},
): Promise<Response> {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-GitHub-Event": options.event ?? "pull_request",
    "X-GitHub-Delivery": options.deliveryId ?? randomUUID(),
  };
  const signature = options.signature === undefined ? sign(raw) : options.signature;
  if (signature !== null) headers["X-Hub-Signature-256"] = signature;
  return fetch(`${baseUrl}/webhooks/github`, { method: "POST", headers, body: raw });
}
