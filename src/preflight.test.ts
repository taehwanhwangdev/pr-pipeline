import { describe, expect, it } from "vitest";
import {
  checkGithubRepo,
  checkOpenAiModels,
  checkSlackAuth,
  formatResult,
} from "./preflight.js";

// 실제 API 호출 없이 가짜 fetch로 확인한다.

const SECRET = "tok-secret-value"; // secret-scan: allow

function fakeFetch(respond: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl: typeof fetch = (input, init = {}) => {
    calls.push({
      url: input instanceof Request ? input.url : String(input),
      init,
    });
    return Promise.resolve(respond());
  };
  return { fetch: impl, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

describe("checkGithubRepo", () => {
  it("200이면 성공, 토큰은 Authorization 헤더로만 보낸다", async () => {
    const fake = fakeFetch(() => json({ full_name: "me/sample" }));
    const result = await checkGithubRepo(SECRET, "me/sample", {
      timeoutMs: 1000,
      fetch: fake.fetch,
    });
    expect(result.ok).toBe(true);
    expect(fake.calls[0]?.url).toBe("https://api.github.com/repos/me/sample");
    expect(fake.calls[0]?.url).not.toContain(SECRET);
    expect(new Headers(fake.calls[0]?.init.headers).get("Authorization")).toBe(
      `Bearer ${SECRET}`,
    );
  });

  it("404면 실패, detail에 HTTP 상태만 싣는다", async () => {
    const fake = fakeFetch(() => json({ message: `bad ${SECRET}` }, 404));
    const result = await checkGithubRepo(SECRET, "me/sample", {
      timeoutMs: 1000,
      fetch: fake.fetch,
    });
    expect(result).toEqual({
      name: "GitHub 샘플 저장소 조회",
      ok: false,
      detail: "HTTP 404",
    });
  });

  it("저장소 이름 형식이 틀리면 호출하지 않고 실패", async () => {
    const fake = fakeFetch(() => json({}));
    const result = await checkGithubRepo(SECRET, "../evil", {
      timeoutMs: 1000,
      fetch: fake.fetch,
    });
    expect(result.ok).toBe(false);
    expect(fake.calls).toHaveLength(0);
  });

  it("fetch가 던지면 오류 메시지 없이 연결 실패", async () => {
    const fake = fakeFetch(() => {
      throw new Error(`boom ${SECRET}`);
    });
    const result = await checkGithubRepo(SECRET, "me/sample", {
      timeoutMs: 1000,
      fetch: fake.fetch,
    });
    expect(result).toEqual({
      name: "GitHub 샘플 저장소 조회",
      ok: false,
      detail: "연결 실패",
    });
  });
});

describe("checkOpenAiModels", () => {
  it("설정한 모델이 모두 목록에 있으면 성공", async () => {
    const fake = fakeFetch(() =>
      json({ data: [{ id: "light" }, { id: "deep" }, { id: "other" }] }),
    );
    const result = await checkOpenAiModels(SECRET, ["light", "deep"], {
      timeoutMs: 1000,
      fetch: fake.fetch,
    });
    expect(result.ok).toBe(true);
    expect(fake.calls[0]?.url).toBe("https://api.openai.com/v1/models");
  });

  it("목록에 없는 모델이 있으면 실패", async () => {
    const fake = fakeFetch(() => json({ data: [{ id: "light" }] }));
    const result = await checkOpenAiModels(SECRET, ["light", "deep"], {
      timeoutMs: 1000,
      fetch: fake.fetch,
    });
    expect(result).toEqual({
      name: "OpenAI 모델 목록 조회",
      ok: false,
      detail: "목록에 없는 모델: deep",
    });
  });

  it("401이면 실패", async () => {
    const fake = fakeFetch(() => json({ error: { message: SECRET } }, 401));
    const result = await checkOpenAiModels(SECRET, ["light"], {
      timeoutMs: 1000,
      fetch: fake.fetch,
    });
    expect(result).toEqual({
      name: "OpenAI 모델 목록 조회",
      ok: false,
      detail: "HTTP 401",
    });
  });
});

describe("checkSlackAuth", () => {
  it("ok:true면 성공", async () => {
    const fake = fakeFetch(() => json({ ok: true, user_id: "U1" }));
    const result = await checkSlackAuth(SECRET, {
      timeoutMs: 1000,
      fetch: fake.fetch,
    });
    expect(result.ok).toBe(true);
    expect(fake.calls[0]?.init.method).toBe("POST");
  });

  it("HTTP 200이어도 ok:false면 error 코드로 실패", async () => {
    const fake = fakeFetch(() => json({ ok: false, error: "invalid_auth" }));
    const result = await checkSlackAuth(SECRET, {
      timeoutMs: 1000,
      fetch: fake.fetch,
    });
    expect(result).toEqual({
      name: "Slack auth.test",
      ok: false,
      detail: "invalid_auth",
    });
  });
});

describe("formatResult", () => {
  it("성공/실패와 이유만 출력한다", () => {
    expect(formatResult({ name: "A", ok: true })).toBe("[성공] A");
    expect(formatResult({ name: "B", ok: false, detail: "HTTP 500" })).toBe(
      "[실패] B (HTTP 500)",
    );
  });
});
