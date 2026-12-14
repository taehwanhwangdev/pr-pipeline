import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { insertRunWithStatus, runStatus } from "../../test/helpers/db.js";
import { uniqueRepo } from "../../test/helpers/github.js";
import { attemptsFor, ROOMY_TIMEOUT_MS, SAMPLE_REPO_DIR, SHORT_TIMEOUT_MS } from "../../test/helpers/sample-repo.js";
import { FakeGithubClient } from "../github.js";
import { FAKE_DEEP_LLM_MODEL, FakeLlmClient, LlmError } from "../llm.js";
import { findTestFollowUp } from "../repositories/attempt-repository.js";
import { NodeTestRunner, type TestRunOutcome, type TestRunner, type TestRunTarget } from "../test-runner.js";
import {
  FAKE_ROOT_CAUSE_TEXT,
  LlmRootCauseAnalyzer,
  parseRootCause,
  ROOT_CAUSE_SYSTEM_PROMPT,
} from "./root-cause-analyzer.js";
import { enterRootCauseAnalysis } from "./run-status-service.js";
import { runTestStage, type TestStageDeps } from "./test-stage.js";
import { downloadedSourceWorkspace, type TestWorkspaceProvider } from "./test-workspace.js";

// U8 실패 시 원인 분류 (spec 5절 T3·T4·T5 + 재분석 상한·하루 상한) + 실제 모드의 받은 소스 폴더.
// 실제 테스트 DB + 샘플 저장소(실제 node --test) + 가짜 GitHub·LLM. 실제 OpenAI·GitHub는 부르지 않는다.
// 샘플 저장소: src/discount.test.ts는 항상 실패, src/slow.test.ts는 약 3초, src/math.test.ts는 통과.

let pool: pg.Pool;

beforeAll(() => {
  pool = new pg.Pool({ connectionString: inject("testDatabaseUrl"), max: 5 });
});

afterAll(async () => {
  await pool.end();
});

interface Harness {
  deps: TestStageDeps & { github: FakeGithubClient };
  llm: FakeLlmClient;
  targets: TestRunTarget[];
  sleeps: number[];
}

/** runs: 실제 러너 대신 차례로 돌려줄 결과(없으면 실제 node --test) */
function harness(
  changedFiles: readonly string[],
  options: { timeoutMs?: number; dailyCallLimit?: number; runs?: Partial<TestRunOutcome>[] } = {},
): Harness {
  const real = new NodeTestRunner({ repoDir: SAMPLE_REPO_DIR, timeoutMs: options.timeoutMs ?? ROOMY_TIMEOUT_MS });
  const targets: TestRunTarget[] = [];
  const scripted = options.runs === undefined ? undefined : [...options.runs];
  const runner: TestRunner = {
    hasFile: (file) => real.hasFile(file),
    run: (target) => {
      targets.push(target);
      const next = scripted?.shift();
      if (next === undefined) return real.run(target);
      const now = new Date();
      return Promise.resolve({
        result: "passed",
        exitCode: 0,
        signal: null,
        outputTail: "",
        startedAt: now,
        finishedAt: now,
        durationMs: 0,
        failedTestFiles: [],
        ...next,
      });
    },
  };
  const llm = new FakeLlmClient(FAKE_ROOT_CAUSE_TEXT, FAKE_DEEP_LLM_MODEL);
  const sleeps: number[] = [];
  const deps = {
    pool,
    github: new FakeGithubClient(changedFiles),
    testRunner: runner,
    log: () => undefined,
    failureHandling: {
      rootCauseAnalyzer: new LlmRootCauseAnalyzer({
        pool,
        llm,
        retry: { maxRetries: 3, baseDelayMs: 1_000, maxDelayMs: 30_000, maxRetryAfterMs: 60_000 },
        timing: {
          sleep: (ms) => {
            sleeps.push(ms);
            return Promise.resolve();
          },
          random: () => 0,
        },
      }),
      dailyCallLimit: options.dailyCallLimit ?? 1_000_000,
    },
  };
  return { deps, llm, targets, sleeps };
}

const rootCauseOk = {
  text: JSON.stringify({
    likelyCause: "할인율 계산에서 100으로 나누는 순서가 바뀜",
    relatedLines: ["src/discount.ts:3"],
    recommendation: "할인 계산식을 원래대로 되돌리세요",
  }),
};

async function reanalysisCount(runId: string): Promise<number> {
  const res = await pool.query<{ n: number }>(`SELECT reanalysis_count AS n FROM pipeline_runs WHERE id = $1`, [runId]);
  return res.rows[0]?.n ?? -1;
}

async function setReanalysisCount(runId: string, n: number): Promise<void> {
  await pool.query(`UPDATE pipeline_runs SET reanalysis_count = $2 WHERE id = $1`, [runId, n]);
}

async function failureReason(runId: string): Promise<string | null> {
  const res = await pool.query<{ reason: string | null }>(`SELECT failure_reason AS reason FROM pipeline_runs WHERE id = $1`, [
    runId,
  ]);
  return res.rows[0]?.reason ?? null;
}

describe("실패 시 원인 분류", () => {
  it("T3 실패 → 실패한 파일만 재실행 → 통과 → 승인 대기 + '불안정 테스트 의심', 원인 분석 0회", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "testing");
    const h = harness(["src/math.ts", "src/strings.ts"], {
      runs: [{ result: "failed", exitCode: 1, outputTail: "flaky", failedTestFiles: ["src/strings.test.ts"] }, {}],
    });

    const result = await runTestStage(h.deps, runId);

    expect(h.targets).toEqual([
      { mode: "selected", testFiles: ["src/math.test.ts", "src/strings.test.ts"] },
      { mode: "selected", testFiles: ["src/strings.test.ts"] },
    ]);
    expect(h.llm.calls).toHaveLength(0);
    expect(result).toMatchObject({
      outcome: "advanced",
      status: "awaiting_approval",
      test: {
        result: "failed",
        rerun: { result: "passed" },
        followUp: { kind: "flaky_suspected", marks: ["불안정 테스트 의심"] },
      },
    });
    expect(await attemptsFor(pool, runId)).toMatchObject([
      { kind: "test_run", result: "failed" },
      { kind: "test_rerun", result: "passed" },
    ]);
    expect(await findTestFollowUp(pool, runId)).toEqual({ kind: "flaky_suspected", marks: ["불안정 테스트 의심"] });
    expect(await reanalysisCount(runId)).toBe(0);
  });

  it("T4 두 번 실패 → 원인 분석 1회 → 승인 대기 + 거절 권고, 재분석 횟수 1 (실제 node --test)", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "testing");
    const h = harness(["src/math.ts", "src/discount.ts"]);
    const seenStatuses: string[] = [];
    const analyzer = h.deps.failureHandling?.rootCauseAnalyzer;
    if (analyzer === undefined) throw new Error("no analyzer");
    h.deps.failureHandling = {
      dailyCallLimit: 1_000_000,
      rootCauseAnalyzer: {
        async analyze(input) {
          seenStatuses.push((await runStatus(pool, runId)).status);
          return analyzer.analyze(input);
        },
      },
    };
    h.llm.script({ ...rootCauseOk, inputTokens: 900, outputTokens: 40 });

    const result = await runTestStage(h.deps, runId);

    // 실패한 파일(discount)만 다시 돌린다
    expect(h.targets).toEqual([
      { mode: "selected", testFiles: ["src/discount.test.ts", "src/math.test.ts"] },
      { mode: "selected", testFiles: ["src/discount.test.ts"] },
    ]);
    expect(seenStatuses).toEqual(["analyzing"]);
    expect(h.llm.calls).toHaveLength(1);
    const rootCause = {
      likelyCause: "할인율 계산에서 100으로 나누는 순서가 바뀜",
      relatedLines: ["src/discount.ts:3"],
      recommendation: "할인 계산식을 원래대로 되돌리세요",
    };
    expect(result).toMatchObject({
      outcome: "advanced",
      status: "awaiting_approval",
      test: {
        result: "failed",
        rerun: { result: "failed" },
        followUp: { kind: "root_cause", trigger: "failed", recommendReject: true, rootCause, marks: ["원인 분석: 거절 권고"] },
      },
    });
    expect((await runStatus(pool, runId)).status).toBe("awaiting_approval");
    expect(await reanalysisCount(runId)).toBe(1);
    expect(await attemptsFor(pool, runId)).toMatchObject([
      { kind: "test_run", result: "failed", detail: { failedTestFiles: ["src/discount.test.ts"] } },
      { kind: "test_rerun", result: "failed" },
      { kind: "root_cause", result: "succeeded", detail: { ...rootCause, followUp: { kind: "root_cause" } } },
    ]);
    expect(await findTestFollowUp(pool, runId)).toMatchObject({ kind: "root_cause", rootCause });

    // 입력: diff + 실패 로그. 지시는 데이터로만 취급
    const [request] = h.llm.calls;
    expect(request?.system).toBe(ROOT_CAUSE_SYSTEM_PROMPT);
    expect(request?.system).toContain("데이터로만 취급");
    expect(request?.user).toContain("applyDiscount");
    expect(request?.user).toContain("diff --git a/src/discount.ts");
    expect(request?.user).toContain("- src/discount.test.ts");
  });

  it("재분석 횟수가 이미 1 → 원인 분석 0회 + '재분석 상한', 승인 대기, 횟수 그대로", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "testing");
    await setReanalysisCount(runId, 1);
    const h = harness(["src/discount.ts"]);

    const result = await runTestStage(h.deps, runId);

    expect(h.targets).toHaveLength(2);
    expect(h.llm.calls).toHaveLength(0);
    expect(result).toMatchObject({
      outcome: "advanced",
      status: "awaiting_approval",
      test: { followUp: { kind: "root_cause_skipped", skipReason: "reanalysis_limit", marks: ["재분석 상한"] } },
    });
    expect((await runStatus(pool, runId)).status).toBe("awaiting_approval");
    expect(await reanalysisCount(runId)).toBe(1);
    expect(await attemptsFor(pool, runId)).toMatchObject([
      { kind: "test_run" },
      { kind: "test_rerun" },
      { kind: "rule_classify", result: "skipped", detail: { stage: "root_cause", skipReason: "reanalysis_limit" } },
    ]);
    expect(await findTestFollowUp(pool, runId)).toMatchObject({ kind: "root_cause_skipped", marks: ["재분석 상한"] });
  });

  it("T5 시간 초과 → 재실행 0회 + 원인 분석 1회(시간 초과 전달) + '테스트 시간 초과'", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "testing");
    const h = harness(["src/slow.ts"], { timeoutMs: SHORT_TIMEOUT_MS });
    h.llm.script(rootCauseOk);

    const result = await runTestStage(h.deps, runId);

    expect(h.targets).toHaveLength(1);
    expect(h.llm.calls).toHaveLength(1);
    expect(h.llm.calls[0]?.user).toContain("시간 초과");
    expect(result).toMatchObject({
      outcome: "advanced",
      status: "awaiting_approval",
      test: {
        result: "timed_out",
        rerun: null,
        followUp: { kind: "root_cause", trigger: "timed_out", marks: ["테스트 시간 초과", "원인 분석: 거절 권고"] },
      },
    });
    expect(await reanalysisCount(runId)).toBe(1);
    expect(await attemptsFor(pool, runId)).toMatchObject([
      { kind: "test_run", result: "timed_out", errorKind: "timeout" },
      { kind: "root_cause", result: "succeeded" },
    ]);
  });

  it("원인 분석 401 → 재시도 없이 작업 실패(llm_non_retryable)", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "testing");
    const h = harness(["src/discount.ts"]);
    h.llm.script(new LlmError("auth", "OpenAI HTTP 401", { status: 401 }));

    const result = await runTestStage(h.deps, runId);

    expect(result).toMatchObject({ outcome: "failed", reason: "llm_non_retryable", test: { followUp: null } });
    expect(h.llm.calls).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
    expect((await runStatus(pool, runId)).status).toBe("failed");
    expect(await failureReason(runId)).toBe("llm_non_retryable");
    expect(await attemptsFor(pool, runId)).toMatchObject([
      { kind: "test_run" },
      { kind: "test_rerun" },
      { kind: "root_cause", result: "failed", errorKind: "auth" },
    ]);
    expect(await findTestFollowUp(pool, runId)).toBeNull();
  });

  it("원인 분석 형식 오류 2번 → 1회 재시도 후 실패(retry_exhausted)", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "testing");
    const h = harness(["src/discount.ts"]);
    h.llm.script({ text: "{nope" }, { text: JSON.stringify({ likelyCause: "x", relatedLines: [] }) });

    const result = await runTestStage(h.deps, runId);

    expect(result).toMatchObject({ outcome: "failed", reason: "retry_exhausted" });
    expect(h.llm.calls).toHaveLength(2);
    expect(await failureReason(runId)).toBe("retry_exhausted");
  });

  it("하루 호출 상한 도달 → 원인 분석 0회, 실패 아님, 표시만 (재분석 횟수 그대로)", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "testing");
    const h = harness(["src/discount.ts"], { dailyCallLimit: 0 });

    const result = await runTestStage(h.deps, runId);

    expect(h.llm.calls).toHaveLength(0);
    expect(result).toMatchObject({
      outcome: "advanced",
      status: "awaiting_approval",
      test: {
        followUp: { kind: "root_cause_skipped", skipReason: "daily_limit", marks: ["일일 호출 상한으로 원인 분석 생략"] },
      },
    });
    expect(await reanalysisCount(runId)).toBe(0);
  });

  it("시간 초과 + 하루 호출 상한 → 원인 분석 없이 '테스트 시간 초과' 표시만", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "testing");
    const h = harness(["src/slow.ts"], { dailyCallLimit: 0, runs: [{ result: "timed_out", exitCode: null, signal: "SIGKILL" }] });

    const result = await runTestStage(h.deps, runId);

    expect(h.targets).toHaveLength(1);
    expect(h.llm.calls).toHaveLength(0);
    expect(result).toMatchObject({
      status: "awaiting_approval",
      test: { followUp: { marks: ["테스트 시간 초과", "일일 호출 상한으로 원인 분석 생략"] } },
    });
  });

  it("처음부터 통과 → 재실행·원인 분석 없음, followUp null", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "testing");
    const h = harness(["src/math.ts"]);

    const result = await runTestStage(h.deps, runId);

    expect(h.targets).toHaveLength(1);
    expect(result).toMatchObject({ status: "awaiting_approval", test: { result: "passed", rerun: null, followUp: null } });
    expect(await findTestFollowUp(pool, runId)).toBeNull();
  });
});

describe("enterRootCauseAnalysis (전이 + 재분석 횟수 +1, 한 트랜잭션)", () => {
  it("테스트 중이 아니면 손 뗌, 횟수도 그대로", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "awaiting_approval");
    await expect(enterRootCauseAnalysis(pool, runId)).resolves.toBe("abandoned");
    expect(await reanalysisCount(runId)).toBe(0);
  });

  it("상한이면 전이도 되돌림(테스트 중 그대로)", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "testing");
    await setReanalysisCount(runId, 1);
    await expect(enterRootCauseAnalysis(pool, runId)).resolves.toBe("limit_reached");
    expect((await runStatus(pool, runId)).status).toBe("testing");
    expect(await reanalysisCount(runId)).toBe(1);
  });

  it("들어가면 고성능 분석 중 + 횟수 1", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "testing");
    await expect(enterRootCauseAnalysis(pool, runId)).resolves.toBe("entered");
    expect((await runStatus(pool, runId)).status).toBe("analyzing");
    expect(await reanalysisCount(runId)).toBe(1);
  });
});

describe("real 모드: downloadSource로 받은 폴더에서 실행", () => {
  async function tmpRoot(): Promise<string> {
    // macOS의 /var → /private/var 같은 링크를 풀어 둔다(출력에 찍히는 경로와 비교)
    return realpath(await mkdtemp(path.join(tmpdir(), "pr-pipeline-ws-test-")));
  }

  function realDeps(
    root: string,
    github: FakeGithubClient,
    wrap?: (provider: TestWorkspaceProvider) => TestWorkspaceProvider,
  ): TestStageDeps {
    const provider = downloadedSourceWorkspace({ github, timeoutMs: ROOMY_TIMEOUT_MS, tmpRoot: root });
    return {
      pool,
      github,
      // 받은 폴더에서 실행하는지 보려고, 고정 러너는 쓰면 실패하게 둔다
      testRunner: {
        hasFile: () => {
          throw new Error("고정 러너를 쓰면 안 됨");
        },
        run: () => Promise.reject(new Error("고정 러너를 쓰면 안 됨")),
      },
      log: () => undefined,
      workspace: wrap === undefined ? provider : wrap(provider),
    };
  }

  it("head SHA로 받은 폴더에서 선정·실행하고, 테스트가 실패해도 폴더를 지운다", async () => {
    const root = await tmpRoot();
    try {
      const headSha = "c".repeat(40);
      const repo = uniqueRepo();
      const runId = await insertRunWithStatus(pool, repo, "testing", headSha);
      const github = new FakeGithubClient(["src/discount.ts"]);
      github.setSourceDir(SAMPLE_REPO_DIR);

      const result = await runTestStage(realDeps(root, github), runId);

      expect(github.downloads).toHaveLength(1);
      expect(github.downloads[0]).toMatchObject({ repo, sha: headSha });
      const destDir = github.downloads[0]?.destDir ?? "";
      expect(path.dirname(destDir)).toBe(root);
      expect(result).toMatchObject({ status: "awaiting_approval", test: { result: "failed" } });
      const [attempt] = await attemptsFor(pool, runId);
      // 실패 스택에 받은 폴더의 경로가 찍힌다 = 그 폴더에서 실행됨
      expect(attempt?.detail?.outputTail).toContain(destDir);
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("테스트 실행 중 예외 → 오류는 위로, 폴더는 지워짐", async () => {
    const root = await tmpRoot();
    try {
      const runId = await insertRunWithStatus(pool, uniqueRepo(), "testing");
      const github = new FakeGithubClient(["src/math.ts"]);
      github.setSourceDir(SAMPLE_REPO_DIR);
      const deps = realDeps(root, github, (provider) => async (ref) => {
        const ws = await provider(ref);
        return {
          runner: { hasFile: (f) => ws.runner.hasFile(f), run: () => Promise.reject(new Error("실행 중 예외")) },
          dispose: () => ws.dispose(),
        };
      });

      await expect(runTestStage(deps, runId)).rejects.toThrow("실행 중 예외");
      expect(github.downloads).toHaveLength(1);
      expect(await readdir(root)).toEqual([]);
      expect((await runStatus(pool, runId)).status).toBe("testing");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("소스 받기 실패 → 오류는 위로, 폴더는 지워짐", async () => {
    const root = await tmpRoot();
    try {
      const runId = await insertRunWithStatus(pool, uniqueRepo(), "testing");
      const github = new FakeGithubClient(["src/math.ts"]);
      github.downloadSource = () => Promise.reject(new Error("tarball 크기 상한 초과"));

      await expect(runTestStage(realDeps(root, github), runId)).rejects.toThrow("tarball 크기 상한 초과");
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("NodeTestRunner.failedTestFiles", () => {
  it("실패한 테스트가 든 파일만 상대 경로로 (전체 실행 포함)", async () => {
    const runner = new NodeTestRunner({ repoDir: SAMPLE_REPO_DIR, timeoutMs: ROOMY_TIMEOUT_MS });
    const selected = await runner.run({ mode: "selected", testFiles: ["src/math.test.ts", "src/discount.test.ts"] });
    expect(selected).toMatchObject({ result: "failed", failedTestFiles: ["src/discount.test.ts"] });
    const passed = await runner.run({ mode: "selected", testFiles: ["src/math.test.ts"] });
    expect(passed.failedTestFiles).toEqual([]);
  });
});

describe("parseRootCause (스키마 검증)", () => {
  it("맞는 출력 → 값", () => {
    expect(parseRootCause(JSON.stringify({ likelyCause: " c ", relatedLines: [" a:1 ", ""], recommendation: "r" }))).toEqual({
      likelyCause: "c",
      relatedLines: ["a:1"],
      recommendation: "r",
    });
  });

  it.each([
    ["JSON 아님", "{x"],
    ["키 빠짐", JSON.stringify({ likelyCause: "c", relatedLines: [] })],
    ["키 더 있음", JSON.stringify({ likelyCause: "c", relatedLines: [], recommendation: "r", approve: true })],
    ["likelyCause 빔", JSON.stringify({ likelyCause: " ", relatedLines: [], recommendation: "r" })],
    ["relatedLines 타입", JSON.stringify({ likelyCause: "c", relatedLines: [1], recommendation: "r" })],
  ])("%s → invalid_response", (_, text) => {
    expect(() => parseRootCause(text)).toThrow(expect.objectContaining({ kind: "invalid_response" }));
  });
});
