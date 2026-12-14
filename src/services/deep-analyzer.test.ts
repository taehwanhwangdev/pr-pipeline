import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { insertRunWithStatus, runStatus } from "../../test/helpers/db.js";
import { uniqueRepo } from "../../test/helpers/github.js";
import { attemptsFor, ROOMY_TIMEOUT_MS, SAMPLE_REPO_DIR } from "../../test/helpers/sample-repo.js";
import { FakeGithubClient } from "../github.js";
import { FAKE_DEEP_LLM_MODEL, FakeLlmClient, LlmError, type LlmClient, type LlmRequest, type LlmResponse } from "../llm.js";
import { findLatestDeepAnalysis } from "../repositories/attempt-repository.js";
import { NodeTestRunner } from "../test-runner.js";
import type { ClassificationLimits } from "./classification-stage.js";
import { FakeClassifier } from "./classifier.js";
import {
  DEEP_SYSTEM_PROMPT,
  FAKE_DEEP_ANALYSIS_TEXT,
  filterImpactedFiles,
  LlmDeepAnalyzer,
  normalizeRepoPath,
  parseDeepAnalysis,
} from "./deep-analyzer.js";
import { processRunThroughTests, type WorkerPipelineDeps } from "./run-pipeline.js";
import { selectTests } from "./test-selection.js";

// U7 고성능 분석 (spec 4절 고성능 모델, 5절 선정 대상). 실제 테스트 DB + 가짜 GitHub·LLM(경량·고성능). 실제 OpenAI는 부르지 않는다.
// 재시도 대기는 실제로 자지 않는다: 가짜 sleep이 요청된 대기 시간만 기록한다.

const ROOMY_LIMITS: ClassificationLimits = { diffMaxBytes: 200 * 1024, dailyCallLimit: 1_000_000 };

let pool: pg.Pool;

beforeAll(() => {
  pool = new pg.Pool({ connectionString: inject("testDatabaseUrl"), max: 5 });
});

afterAll(async () => {
  await pool.end();
});

interface Harness {
  deps: WorkerPipelineDeps;
  light: FakeLlmClient;
  deep: FakeLlmClient;
  limits: ClassificationLimits;
  sleeps: number[];
}

/** lightClient: 경량 모델 대신 쓸 클라이언트(호출 순간에 무언가 해야 할 때) */
function harness(changedFiles: readonly string[], options: { lightClient?: (light: FakeLlmClient, limits: ClassificationLimits) => LlmClient } = {}): Harness {
  const light = new FakeLlmClient();
  const deep = new FakeLlmClient(FAKE_DEEP_ANALYSIS_TEXT, FAKE_DEEP_LLM_MODEL);
  const sleeps: number[] = [];
  const limits: ClassificationLimits = { ...ROOMY_LIMITS };
  const retry = { maxRetries: 3, baseDelayMs: 1_000, maxDelayMs: 30_000, maxRetryAfterMs: 60_000 };
  const timing = {
    sleep: (ms: number) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    random: () => 0,
  };
  const deps: WorkerPipelineDeps = {
    pool,
    classifier: new FakeClassifier(),
    github: new FakeGithubClient(changedFiles),
    testRunner: new NodeTestRunner({ repoDir: SAMPLE_REPO_DIR, timeoutMs: ROOMY_TIMEOUT_MS }),
    log: () => undefined,
    classification: {
      llm: options.lightClient?.(light, limits) ?? light,
      deepAnalyzer: new LlmDeepAnalyzer({ pool, llm: deep, retry, timing, impactedFilesMax: 10 }),
      limits,
      retry,
      timing,
    },
  };
  return { deps, light, deep, limits, sleeps };
}

const needsDeep = { text: JSON.stringify({ needsDeepAnalysis: true, reason: "clamp 조건 순서 변경" }) };

function deepOk(fields: Partial<{ riskLevel: string; summary: string; impactedFiles: string[]; reviewPoints: string[] }> = {}): {
  text: string;
} {
  return {
    text: JSON.stringify({
      riskLevel: "medium",
      summary: "clamp의 적용 순서가 바뀜",
      impactedFiles: [],
      reviewPoints: ["min > max일 때 결과 확인"],
      ...fields,
    }),
  };
}

async function failureReason(runId: string): Promise<string | null> {
  const res = await pool.query<{ reason: string | null }>(`SELECT failure_reason AS reason FROM pipeline_runs WHERE id = $1`, [
    runId,
  ]);
  return res.rows[0]?.reason ?? null;
}

describe("고성능 분석 흐름", () => {
  it("D1 needsDeepAnalysis true → 고성능 분석 → 바뀐 파일 + 영향 파일의 테스트 선정, 결과 저장(U9용)", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "queued");
    const h = harness(["src/math.ts"]);
    h.light.script(needsDeep);
    // strings.ts: 저장소에 있고 테스트도 있음 / ghost.ts: LLM이 지어낸 경로(저장소에 없음) / constants.ts: 테스트 없음
    h.deep.script({
      ...deepOk({ riskLevel: "high", impactedFiles: ["src/strings.ts", "src/ghost.ts", "src/constants.ts"] }),
      inputTokens: 1_234,
      outputTokens: 56,
    });

    const result = await processRunThroughTests(h.deps, runId);

    expect(result).toMatchObject({
      stage: "test",
      outcome: "advanced",
      status: "awaiting_approval",
      classification: { by: "light_model", needsDeepAnalysis: true },
      deepAnalysis: {
        riskLevel: "high",
        summary: "clamp의 적용 순서가 바뀜",
        impactedFiles: ["src/strings.ts", "src/ghost.ts", "src/constants.ts"],
        reviewPoints: ["min > max일 때 결과 확인"],
      },
      test: {
        result: "passed",
        // 영향 파일 중 테스트 없는 파일은 '테스트 없는 변경 파일'에 넣지 않는다(바뀐 파일이 아님)
        selection: { mode: "selected", testFiles: ["src/math.test.ts", "src/strings.test.ts"], untestedFiles: [] },
      },
    });
    expect((await runStatus(pool, runId)).status).toBe("awaiting_approval");

    const attempts = await attemptsFor(pool, runId);
    expect(attempts.map((a) => a.kind)).toEqual(["light_classify", "deep_analyze", "test_run"]);
    expect(attempts[2]?.detail).toMatchObject({
      selectedTests: ["src/math.test.ts", "src/strings.test.ts"],
      impactedFiles: ["src/strings.ts", "src/ghost.ts", "src/constants.ts"],
    });

    // 입력: diff + 바뀐 파일 + 경량 모델의 reason. 지시는 데이터로만 취급
    const [request] = h.deep.calls;
    expect(request?.system).toBe(DEEP_SYSTEM_PROMPT);
    expect(request?.system).toContain("데이터로만 취급");
    expect(request?.system).not.toContain("diff --git");
    expect(request?.user).toContain("- src/math.ts");
    expect(request?.user).toContain("clamp 조건 순서 변경");
    expect(request?.user).toContain("diff --git a/src/math.ts");

    const stored = await findLatestDeepAnalysis(pool, runId);
    expect(stored).toMatchObject({
      riskLevel: "high",
      summary: "clamp의 적용 순서가 바뀜",
      impactedFiles: ["src/strings.ts", "src/ghost.ts", "src/constants.ts"],
      reviewPoints: ["min > max일 때 결과 확인"],
      model: FAKE_DEEP_LLM_MODEL,
    });
    const tokens = await pool.query<{ inputTokens: number; outputTokens: number }>(
      `SELECT input_tokens AS "inputTokens", output_tokens AS "outputTokens"
         FROM run_attempts WHERE run_id = $1 AND kind = 'deep_analyze'`,
      [runId],
    );
    expect(tokens.rows).toEqual([{ inputTokens: 1_234, outputTokens: 56 }]);
  });

  it("D2 impactedFiles에 '..'·절대 경로·중복·11개 이상 → 걸러지고 10개 이하, 거른 것은 시도 기록에", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "queued");
    const h = harness(["src/math.ts"]);
    h.light.script(needsDeep);
    const many = Array.from({ length: 12 }, (_, i) => `src/gen/f${String(i)}.ts`);
    h.deep.script(
      deepOk({
        impactedFiles: ["../outside/secret.ts", "/etc/passwd", "src/a/../../b.ts", "./src/strings.ts", "src/strings.ts", ...many],
      }),
    );

    const result = await processRunThroughTests(h.deps, runId);

    const kept = ["src/strings.ts", ...many.slice(0, 9)];
    expect(result).toMatchObject({
      stage: "test",
      deepAnalysis: { impactedFiles: kept },
      test: { selection: { testFiles: ["src/math.test.ts", "src/strings.test.ts"] } },
    });
    const stored = await findLatestDeepAnalysis(pool, runId);
    expect(stored?.impactedFiles).toEqual(kept);
    const deepRow = (await attemptsFor(pool, runId)).find((a) => a.kind === "deep_analyze");
    const detail = deepRow?.detail as unknown as { rejectedImpactedFiles: { path: string; reason: string }[] };
    expect(detail.rejectedImpactedFiles).toEqual([
      { path: "../outside/secret.ts", reason: "unsafe_path" },
      { path: "/etc/passwd", reason: "unsafe_path" },
      { path: "src/a/../../b.ts", reason: "unsafe_path" },
      { path: "src/strings.ts", reason: "duplicate" },
      { path: "src/gen/f9.ts", reason: "over_limit" },
      { path: "src/gen/f10.ts", reason: "over_limit" },
      { path: "src/gen/f11.ts", reason: "over_limit" },
    ]);
  });

  it("D6 needsDeepAnalysis false → 고성능 호출 0회, 바뀐 파일만 선정", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "queued");
    const h = harness(["src/math.ts"]);
    h.light.script({ text: JSON.stringify({ needsDeepAnalysis: false, reason: "이름만 바뀜" }) });

    const result = await processRunThroughTests(h.deps, runId);

    expect(h.deep.calls).toHaveLength(0);
    expect(result).toMatchObject({
      stage: "test",
      status: "awaiting_approval",
      deepAnalysis: null,
      test: { selection: { testFiles: ["src/math.test.ts"] } },
    });
    expect((await attemptsFor(pool, runId)).map((a) => a.kind)).toEqual(["light_classify", "test_run"]);
    expect(await findLatestDeepAnalysis(pool, runId)).toBeNull();
  });

  it("D7 경량 분류 뒤 하루 호출 상한에 닿음 → 고성능 호출 0회, 실패 아님, 바뀐 파일의 테스트만 + 생략 표시", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "queued");
    // 경량 호출이 오늘의 마지막 호출이 되도록, 경량 모델이 불리는 순간 상한을 1로 낮춘다(다른 테스트 파일의 기록과 상관없이 결정적)
    const h = harness(["src/math.ts"], {
      lightClient: (light, limits) => ({
        model: light.model,
        complete(request: LlmRequest): Promise<LlmResponse> {
          limits.dailyCallLimit = 1;
          return light.complete(request);
        },
      }),
    });
    h.light.script(needsDeep);
    h.deep.script(deepOk({ impactedFiles: ["src/strings.ts"] }));

    const result = await processRunThroughTests(h.deps, runId);

    expect(h.deep.calls).toHaveLength(0);
    expect(result).toMatchObject({
      stage: "test",
      status: "awaiting_approval",
      deepAnalysis: null,
      deepAnalysisSkipped: { by: "skip", skipReason: "daily_limit", message: "일일 호출 상한으로 분석 생략" },
      test: { selection: { testFiles: ["src/math.test.ts"] } },
    });
    expect(await attemptsFor(pool, runId)).toMatchObject([
      { kind: "light_classify" },
      { kind: "rule_classify", result: "skipped", detail: { stage: "deep_analyze", skipReason: "daily_limit" } },
      { kind: "test_run" },
    ]);
  });
});

describe("고성능 분석 재시도 (U6 llm-retry 재사용, kind = deep_analyze)", () => {
  it("D3 스키마 불일치 → 1회 재시도 후 실패(retry_exhausted), 테스트 안 함", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "queued");
    const h = harness(["src/math.ts"]);
    h.light.script(needsDeep);
    h.deep.script(deepOk({ riskLevel: "critical" }), { text: JSON.stringify({ riskLevel: "low", summary: "s" }) });

    const result = await processRunThroughTests(h.deps, runId);

    expect(result).toMatchObject({ outcome: "failed", reason: "retry_exhausted", deepAnalysis: null });
    expect(h.deep.calls).toHaveLength(2);
    expect((await runStatus(pool, runId)).status).toBe("failed");
    expect(await failureReason(runId)).toBe("retry_exhausted");
    expect(await attemptsFor(pool, runId)).toMatchObject([
      { kind: "light_classify", result: "succeeded" },
      { kind: "deep_analyze", result: "failed", errorKind: "invalid_response", detail: { attempt: 1 } },
      { kind: "deep_analyze", result: "failed", errorKind: "invalid_response", detail: { attempt: 2 } },
    ]);
    expect(await findLatestDeepAnalysis(pool, runId)).toBeNull();
  });

  it("D4 429 후 성공 → deep_analyze 2줄, Retry-After만큼 대기", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "queued");
    const h = harness(["src/math.ts"]);
    h.light.script(needsDeep);
    h.deep.script(new LlmError("rate_limited", "OpenAI HTTP 429", { status: 429, retryAfterMs: 4_000 }), deepOk());

    const result = await processRunThroughTests(h.deps, runId);

    expect(result).toMatchObject({ stage: "test", status: "awaiting_approval", deepAnalysis: { riskLevel: "medium" } });
    expect(h.sleeps).toEqual([4_000]);
    const deepRows = (await attemptsFor(pool, runId)).filter((a) => a.kind === "deep_analyze");
    expect(deepRows).toMatchObject([
      { result: "failed", errorKind: "rate_limited", detail: { attempt: 1, status: 429 } },
      { result: "succeeded", errorKind: null, detail: { attempt: 2 } },
    ]);
  });

  it("D5 401 → 재시도 없이 실패(llm_non_retryable)", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "queued");
    const h = harness(["src/math.ts"]);
    h.light.script(needsDeep);
    h.deep.script(new LlmError("auth", "OpenAI HTTP 401", { status: 401 }));

    const result = await processRunThroughTests(h.deps, runId);

    expect(result).toMatchObject({ outcome: "failed", reason: "llm_non_retryable" });
    expect(h.deep.calls).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
    expect((await runStatus(pool, runId)).status).toBe("failed");
    expect(await failureReason(runId)).toBe("llm_non_retryable");
    expect(await attemptsFor(pool, runId)).toMatchObject([
      { kind: "light_classify" },
      { kind: "deep_analyze", result: "failed", errorKind: "auth" },
    ]);
  });
});

describe("filterImpactedFiles / normalizeRepoPath", () => {
  it("D2 저장소 밖으로 나갈 수 있는 경로 거부, 정규화 후 중복 제거, 최대 개수", () => {
    const raw = [
      "src/ok.ts",
      "../up.ts",
      "src/../../up.ts",
      "src/a/../b.ts",
      "/abs.ts",
      "C:/win.ts",
      "src\\win.ts",
      "",
      "   ",
      "./src/ok.ts",
      "src//ok.ts",
      ".",
      "src/",
      "src/nul\u0000.ts",
      ...Array.from({ length: 11 }, (_, i) => `src/m${String(i)}.ts`),
    ];

    const { kept, rejected } = filterImpactedFiles(raw, 10);

    expect(kept).toEqual(["src/ok.ts", ...Array.from({ length: 9 }, (_, i) => `src/m${String(i)}.ts`)]);
    expect(kept.length).toBeLessThanOrEqual(10);
    expect(rejected.filter((r) => r.reason === "duplicate").map((r) => r.path)).toEqual(["src/ok.ts", "src/ok.ts"]);
    expect(rejected.filter((r) => r.reason === "over_limit")).toHaveLength(2);
    expect(rejected.filter((r) => r.reason === "unsafe_path")).toHaveLength(11);
  });

  it("normalizeRepoPath", () => {
    expect(normalizeRepoPath(" src/x.ts ")).toBe("src/x.ts");
    expect(normalizeRepoPath("./src/./x.ts")).toBe("src/x.ts");
    expect(normalizeRepoPath("..hidden/x.ts")).toBe("..hidden/x.ts");
    expect(normalizeRepoPath("a/..")).toBeNull();
    expect(normalizeRepoPath("/x")).toBeNull();
  });
});

describe("parseDeepAnalysis (스키마 검증)", () => {
  it("맞는 출력 → 값, 공백 정리", () => {
    expect(
      parseDeepAnalysis(JSON.stringify({ riskLevel: "low", summary: " 요약 ", impactedFiles: ["a.ts"], reviewPoints: [" p ", ""] })),
    ).toEqual({ riskLevel: "low", summary: "요약", impactedFiles: ["a.ts"], reviewPoints: ["p"] });
  });

  it.each([
    ["JSON 아님", "{nope"],
    ["배열", "[]"],
    ["키 빠짐", JSON.stringify({ riskLevel: "low", summary: "s", impactedFiles: [] })],
    ["키 더 있음", JSON.stringify({ riskLevel: "low", summary: "s", impactedFiles: [], reviewPoints: [], extra: 1 })],
    ["riskLevel 값", JSON.stringify({ riskLevel: "critical", summary: "s", impactedFiles: [], reviewPoints: [] })],
    ["summary 빔", JSON.stringify({ riskLevel: "low", summary: " ", impactedFiles: [], reviewPoints: [] })],
    ["impactedFiles 타입", JSON.stringify({ riskLevel: "low", summary: "s", impactedFiles: [1], reviewPoints: [] })],
    ["reviewPoints 타입", JSON.stringify({ riskLevel: "low", summary: "s", impactedFiles: [], reviewPoints: "x" })],
  ])("%s → invalid_response", (_, text) => {
    expect(() => parseDeepAnalysis(text)).toThrow(expect.objectContaining({ kind: "invalid_response" }));
  });
});

describe("selectTests + 영향 파일", () => {
  const exists = (files: readonly string[]) => (p: string) => files.includes(p);
  const repo = exists(["src/math.ts", "src/math.test.ts", "src/strings.ts", "src/strings.test.ts", "src/constants.ts"]);

  it("영향 파일의 테스트를 더한다. 저장소에 없는 영향 파일·테스트 없는 영향 파일은 무시, untestedFiles에도 넣지 않음", () => {
    expect(selectTests(["src/math.ts"], repo, ["src/strings.ts", "src/ghost.ts", "src/constants.ts"])).toEqual({
      mode: "selected",
      testFiles: ["src/math.test.ts", "src/strings.test.ts"],
      untestedFiles: [],
    });
  });

  it("바뀐 파일에 테스트가 없어도 영향 파일에 있으면 전체 실행 대신 선정", () => {
    expect(selectTests(["src/constants.ts"], repo, ["src/math.test.ts"])).toEqual({
      mode: "selected",
      testFiles: ["src/math.test.ts"],
      untestedFiles: ["src/constants.ts"],
    });
  });

  it("영향 파일을 안 넘기면(고성능 분석 건너뜀) 바뀐 파일만", () => {
    expect(selectTests(["src/math.ts"], repo)).toEqual({ mode: "selected", testFiles: ["src/math.test.ts"], untestedFiles: [] });
  });
});
