import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildTarGz, TOP } from "../test/helpers/tar.js";
import { GithubApiError, HttpGithubClient } from "./github-http.js";
import { TarballRejectedError } from "./tarball.js";

// 실제 GitHub 호출 없이 가짜 fetch로 확인한다.

const TOKEN = "ghp_testTokenValue1234567890"; // secret-scan: allow
const SHA = "c".repeat(40);
const LIMITS = { maxCompressedBytes: 64 * 1024, maxUnpackedBytes: 256 * 1024 };

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(respond: (url: string, init: RequestInit) => Response | Promise<Response>): {
  fetch: typeof fetch;
  calls: Call[];
} {
  const calls: Call[] = [];
  const impl: typeof fetch = (input, init = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    return Promise.resolve(respond(url, init));
  };
  return { fetch: impl, calls };
}

function client(f: typeof fetch): HttpGithubClient {
  return new HttpGithubClient({ token: TOKEN, tarballLimits: LIMITS, fetch: f });
}

function headers(call: Call | undefined): Record<string, string> {
  return (call?.init.headers ?? {}) as Record<string, string>;
}

let dest: string;
beforeEach(async () => {
  dest = path.join(await mkdtemp(path.join(tmpdir(), "gh-http-test-")), "dest");
});
afterEach(async () => {
  await rm(path.dirname(dest), { recursive: true, force: true });
});

describe("HttpGithubClient", () => {
  it("getPullRequestHead: 토큰은 Authorization 헤더로만, URL에는 없다", async () => {
    const f = fakeFetch(() => Response.json({ head: { sha: SHA } }));

    await expect(client(f.fetch).getPullRequestHead("me/sample", 7)).resolves.toBe(SHA);

    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.url).toBe("https://api.github.com/repos/me/sample/pulls/7");
    expect(f.calls[0]?.url).not.toContain(TOKEN);
    expect(headers(f.calls[0]).Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("getPullRequestDiff: diff 미디어 타입으로 요청하고 본문 텍스트를 돌려준다", async () => {
    const f = fakeFetch(() => new Response("diff --git a/x b/x\n"));

    await expect(client(f.fetch).getPullRequestDiff("me/sample", 7)).resolves.toBe("diff --git a/x b/x\n");
    expect(headers(f.calls[0]).Accept).toBe("application/vnd.github.diff");
  });

  it("setCommitStatus: context 'pr-pipeline', description 140자로 자름", async () => {
    const f = fakeFetch(() => Response.json({}, { status: 201 }));

    await client(f.fetch).setCommitStatus("me/sample", SHA, "success", "x".repeat(200));

    expect(f.calls[0]?.url).toBe(`https://api.github.com/repos/me/sample/statuses/${SHA}`);
    expect(f.calls[0]?.init.method).toBe("POST");
    expect(JSON.parse(f.calls[0]?.init.body as string)).toEqual({
      state: "success",
      description: "x".repeat(140),
      context: "pr-pipeline",
    });
  });

  it("listChangedFiles: 페이지를 넘기며 파일 이름을 모은다", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ filename: `f${String(i)}.ts` }));
    const f = fakeFetch((url) => Response.json(/[?&]page=1$/.test(url) ? page1 : [{ filename: "last.ts" }]));

    const files = await client(f.fetch).listChangedFiles({ repo: "me/sample", prNumber: 7, headSha: SHA });

    expect(files).toHaveLength(101);
    expect(files.at(-1)).toBe("last.ts");
    expect(f.calls).toHaveLength(2);
  });

  it("downloadSource: tarball을 받아 destDir에 푼다", async () => {
    const gz = buildTarGz([{ type: "file", path: `${TOP}src/a.ts`, content: "a" }]);
    const f = fakeFetch(() => new Response(gz));

    await client(f.fetch).downloadSource("me/sample", SHA, dest);

    expect(f.calls[0]?.url).toBe(`https://api.github.com/repos/me/sample/tarball/${SHA}`);
    expect(await readFile(path.join(dest, "src/a.ts"), "utf8")).toBe("a");
  });

  it("downloadSource: 받는 크기 상한 초과 → 거부 (content-length / 실제로 받은 바이트)", async () => {
    const big = Buffer.alloc(LIMITS.maxCompressedBytes + 1, 1);
    const declared = fakeFetch(
      () => new Response(big, { headers: { "content-length": String(big.length) } }),
    );
    await expect(client(declared.fetch).downloadSource("me/sample", SHA, dest)).rejects.toThrow(TarballRejectedError);

    // content-length 없이 스트림으로 오는 경우
    const streamed = fakeFetch(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              for (let i = 0; i < 4; i++) controller.enqueue(new Uint8Array(LIMITS.maxCompressedBytes / 2));
              controller.close();
            },
          }),
        ),
    );
    await expect(client(streamed.fetch).downloadSource("me/sample", SHA, dest)).rejects.toThrow(/크기 상한 초과/);
  });

  it("downloadSource: 리다이렉트는 직접 따라가고, 두 번째 요청에는 Authorization 헤더가 없다", async () => {
    const gz = buildTarGz([{ type: "file", path: `${TOP}src/a.ts`, content: "a" }]);
    const codeload = "https://codeload.github.com/me/sample/legacy.tar.gz/abc?token=TEMP";
    const f = fakeFetch((url) =>
      url.startsWith("https://api.github.com/")
        ? new Response(null, { status: 302, headers: { location: codeload } })
        : new Response(gz),
    );

    await client(f.fetch).downloadSource("me/sample", SHA, dest);

    expect(f.calls).toHaveLength(2);
    expect(f.calls[0]?.init.redirect).toBe("manual");
    expect(headers(f.calls[0]).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(f.calls[1]?.url).toBe(codeload);
    expect(f.calls[1]?.init.redirect).toBe("manual");
    expect(Object.keys(headers(f.calls[1])).map((k) => k.toLowerCase())).not.toContain("authorization");
    expect(JSON.stringify(f.calls[1]?.init)).not.toContain(TOKEN);
    expect(await readFile(path.join(dest, "src/a.ts"), "utf8")).toBe("a");
  });

  it("downloadSource: https가 아닌 리다이렉트 → 거부, 따라가지 않음", async () => {
    const f = fakeFetch(
      () => new Response(null, { status: 302, headers: { location: "http://codeload.github.com/x.tar.gz" } }),
    );
    await expect(client(f.fetch).downloadSource("me/sample", SHA, dest)).rejects.toThrow(/https가 아닌 리다이렉트/);
    expect(f.calls).toHaveLength(1);
  });

  it("downloadSource: 리다이렉트 횟수 상한 초과 → 거부", async () => {
    const f = fakeFetch(
      () => new Response(null, { status: 302, headers: { location: "https://codeload.github.com/loop" } }),
    );
    await expect(client(f.fetch).downloadSource("me/sample", SHA, dest)).rejects.toThrow(/리다이렉트 횟수 상한/);
    expect(f.calls.length).toBeLessThanOrEqual(4);
    expect(f.calls.slice(1).every((c) => !("Authorization" in headers(c)))).toBe(true);
  });

  it("downloadSource: 리다이렉트된 요청의 오류 메시지에 URL 쿼리(임시 토큰)를 싣지 않는다", async () => {
    const f = fakeFetch((url) =>
      url.startsWith("https://api.github.com/")
        ? new Response(null, { status: 302, headers: { location: "https://codeload.github.com/x?token=TEMPSECRET" } })
        : new Response("nope", { status: 404 }),
    );
    const err = await client(f.fetch).downloadSource("me/sample", SHA, dest).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GithubApiError);
    expect((err as Error).message).toContain("codeload.github.com");
    expect((err as Error).message).not.toContain("TEMPSECRET");
  });

  it("형식이 아닌 저장소 이름·SHA는 요청 전에 거부 (경로 끼워 넣기 방지)", async () => {
    const f = fakeFetch(() => Response.json({}));
    await expect(client(f.fetch).getPullRequestHead("me/sample/../other", 1)).rejects.toThrow(/저장소 이름/);
    await expect(client(f.fetch).downloadSource("me/sample", "../x", dest)).rejects.toThrow(/SHA/);
    expect(f.calls).toEqual([]);
  });
});

describe("오류 메시지·로그에 토큰이 들어가지 않음", () => {
  it("HTTP 오류: 응답 본문에 토큰이 들어 있어도 가린다", async () => {
    const f = fakeFetch(() => new Response(`Bad credentials for ${TOKEN}`, { status: 401 }));

    const err = await client(f.fetch)
      .getPullRequestHead("me/sample", 7)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GithubApiError);
    expect((err as GithubApiError).status).toBe(401);
    expect((err as Error).message).toContain("HTTP 401");
    expect((err as Error).message).not.toContain(TOKEN);
    expect(String((err as Error).stack)).not.toContain(TOKEN);
  });

  it("네트워크 오류: 원인 메시지에 토큰이 있어도 가린다", async () => {
    const f = fakeFetch(() => {
      throw new Error(`connect failed (auth ${TOKEN})`);
    });

    const err = await client(f.fetch)
      .getPullRequestDiff("me/sample", 7)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(GithubApiError);
    expect((err as Error).message).not.toContain(TOKEN);
    expect((err as Error).message).toContain("[REDACTED]");
  });

  it("빈 토큰으로는 만들 수 없다", () => {
    expect(() => new HttpGithubClient({ token: "", tarballLimits: LIMITS })).toThrow();
  });
});
