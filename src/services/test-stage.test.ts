import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { forceRunStatus, insertRunWithStatus, runStatus } from "../../test/helpers/db.js";
import { uniqueRepo } from "../../test/helpers/github.js";
import { attemptsFor, ROOMY_TIMEOUT_MS, SAMPLE_REPO_DIR, SHORT_TIMEOUT_MS } from "../../test/helpers/sample-repo.js";
import { FakeGithubClient } from "../github.js";
import { NodeTestRunner, type TestRunner, type TestRunTarget } from "../test-runner.js";
import { FakeClassifier } from "./classifier.js";
import { processRunThroughTests } from "./run-pipeline.js";
import { runTestStage, type TestStageDeps } from "./test-stage.js";

// 테스트 단계 최소판 (spec 5절 선정·실행): 테스트 중 → 선정 → 실행 → 시도 기록 → 승인 대기.

let pool: pg.Pool;

beforeAll(() => {
  pool = new pg.Pool({ connectionString: inject("testDatabaseUrl"), max: 5 });
});

afterAll(async () => {
  await pool.end();
});

function deps(
  changedFiles: readonly string[],
  testRunner: TestRunner = new NodeTestRunner({ repoDir: SAMPLE_REPO_DIR, timeoutMs: ROOMY_TIMEOUT_MS }),
): TestStageDeps & { github: FakeGithubClient; logs: string[] } {
  const logs: string[] = [];
  return { pool, github: new FakeGithubClient(changedFiles), testRunner, log: (m) => logs.push(m), logs };
}

describe("runTestStage", () => {
  it("통과 → 승인 대기 + 시도 기록(test_run, 시각·소요 ms·선정된 테스트·종료 코드·출력 끝부분)", async () => {
    const repo = uniqueRepo();
    const runId = await insertRunWithStatus(pool, repo, "testing", "b".repeat(40));
    const d = deps(["src/math.ts", "src/constants.ts"]);

    const result = await runTestStage(d, runId);

    expect(result).toMatchObject({ outcome: "advanced", status: "awaiting_approval", test: { result: "passed" } });
    expect(d.github.calls).toEqual([{ repo, prNumber: 1, headSha: "b".repeat(40) }]);
    expect((await runStatus(pool, runId)).status).toBe("awaiting_approval");

    const attempts = await attemptsFor(pool, runId);
    expect(attempts).toHaveLength(1);
    const [attempt] = attempts;
    expect(attempt).toMatchObject({ kind: "test_run", result: "passed", errorKind: null });
    expect(attempt?.durationMs).toBeGreaterThanOrEqual(0);
    expect(attempt?.finishedAt?.getTime()).toBeGreaterThanOrEqual(attempt?.startedAt.getTime() ?? Infinity);
    expect(attempt?.detail).toMatchObject({
      mode: "selected",
      selectedTests: ["src/math.test.ts"],
      untestedFiles: ["src/constants.ts"],
      exitCode: 0,
    });
    expect(attempt?.detail?.outputTail).toContain("clamp");
  });

  it("실패 → 그래도 승인 대기, 결과는 실패로 표시·기록", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "testing");

    const result = await runTestStage(deps(["src/discount.ts"]), runId);

    expect(result).toMatchObject({ outcome: "advanced", status: "awaiting_approval", test: { result: "failed" } });
    expect((await runStatus(pool, runId)).status).toBe("awaiting_approval");
    const [attempt] = await attemptsFor(pool, runId);
    expect(attempt).toMatchObject({ kind: "test_run", result: "failed" });
    expect(attempt?.detail?.selectedTests).toEqual(["src/discount.test.ts"]);
    expect(attempt?.detail?.exitCode).not.toBe(0);
    expect(attempt?.detail?.outputTail).toContain("applyDiscount");
  });

  it("T5 시간 초과 → 프로세스 종료 + 시도 기록(timed_out), 승인 대기로 가고 결과에 표시", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "testing");
    const runner = new NodeTestRunner({ repoDir: SAMPLE_REPO_DIR, timeoutMs: SHORT_TIMEOUT_MS });

    const result = await runTestStage(deps(["src/slow.ts"], runner), runId);

    expect(result).toMatchObject({ outcome: "advanced", status: "awaiting_approval", test: { result: "timed_out" } });
    const [attempt] = await attemptsFor(pool, runId);
    expect(attempt).toMatchObject({ kind: "test_run", result: "timed_out", errorKind: "timeout" });
    expect(attempt?.detail).toMatchObject({ selectedTests: ["src/slow.test.ts"], exitCode: null, signal: "SIGKILL" });
    expect(attempt?.durationMs).toBeLessThan(2000);
  });

  it("T2 맞는 테스트 없음 → 전체 실행 + 테스트 없는 변경 파일 기록", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "testing");
    const real = new NodeTestRunner({ repoDir: SAMPLE_REPO_DIR, timeoutMs: ROOMY_TIMEOUT_MS });
    const targets: TestRunTarget[] = [];
    // 실제 전체 실행은 test-runner.test.ts에서 확인한다. 여기서는 무엇을 실행하라고 했는지만 본다
    const recording: TestRunner = {
      hasFile: (file) => real.hasFile(file),
      run: (target) => {
        targets.push(target);
        const now = new Date();
        return Promise.resolve({
          result: "passed",
          exitCode: 0,
          signal: null,
          outputTail: "ok",
          startedAt: now,
          finishedAt: now,
          durationMs: 0,
        });
      },
    };

    const result = await runTestStage(deps(["src/constants.ts", "README.md"], recording), runId);

    expect(targets).toEqual([{ mode: "all" }]);
    expect(result).toMatchObject({
      outcome: "advanced",
      test: { selection: { mode: "all", untestedFiles: ["src/constants.ts"] } },
    });
    const [attempt] = await attemptsFor(pool, runId);
    expect(attempt?.detail).toMatchObject({ mode: "all", selectedTests: [], untestedFiles: ["src/constants.ts"] });
  });

  it("테스트하는 동안 밀려남 → 전이하지 않고 손 뗌 (시도 기록은 남음)", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "testing");
    const real = new NodeTestRunner({ repoDir: SAMPLE_REPO_DIR, timeoutMs: ROOMY_TIMEOUT_MS });
    const superseding: TestRunner = {
      hasFile: (file) => real.hasFile(file),
      run: async (target) => {
        await forceRunStatus(pool, runId, "superseded");
        return real.run(target);
      },
    };
    const d = deps(["src/math.ts"], superseding);

    const result = await runTestStage(d, runId);

    expect(result).toMatchObject({ outcome: "abandoned", at: "testing", test: { result: "passed" } });
    expect((await runStatus(pool, runId)).status).toBe("superseded");
    expect(await attemptsFor(pool, runId)).toHaveLength(1);
    expect(d.logs.some((line) => line.includes("손 뗌"))).toBe(true);
  });

  it("테스트 중이 아닌 작업 → 테스트는 돌아도 전이하지 않음 (상태 확인은 마지막 전이에서)", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "awaiting_approval");

    const result = await runTestStage(deps(["src/math.ts"]), runId);

    expect(result.outcome).toBe("abandoned");
    expect((await runStatus(pool, runId)).status).toBe("awaiting_approval");
  });

  it("바뀐 파일이 샘플 저장소 밖 테스트 파일을 가리킴 → 선정되지 않고 실행되지 않음", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "testing");
    const real = new NodeTestRunner({ repoDir: SAMPLE_REPO_DIR, timeoutMs: ROOMY_TIMEOUT_MS });
    const targets: TestRunTarget[] = [];
    const recording: TestRunner = {
      hasFile: (file) => real.hasFile(file),
      run: (target) => {
        targets.push(target);
        return real.run(target);
      },
    };

    // ../../../src/smoke.test.ts는 이 프로젝트에 실제로 있는 파일이다
    await runTestStage(deps(["src/math.ts", "../../../src/smoke.test.ts"], recording), runId);

    expect(targets).toEqual([{ mode: "selected", testFiles: ["src/math.test.ts"] }]);
  });

  it("없는 작업 → 손 뗌, GitHub 조회·실행 안 함", async () => {
    const d = deps(["src/math.ts"]);
    await expect(runTestStage(d, "999999999")).resolves.toEqual({ outcome: "skipped" });
    expect(d.github.calls).toEqual([]);
  });
});

describe("processRunThroughTests (워커 흐름)", () => {
  it("대기 → 분류 중 → 테스트 중 → 승인 대기, 시도 기록 1줄", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "queued");
    const d = { ...deps(["src/strings.ts"]), classifier: new FakeClassifier() };

    const result = await processRunThroughTests(d, runId);

    expect(result).toMatchObject({
      stage: "test",
      outcome: "advanced",
      status: "awaiting_approval",
      test: { result: "passed" },
    });
    expect((await runStatus(pool, runId)).status).toBe("awaiting_approval");
    expect(await attemptsFor(pool, runId)).toMatchObject([{ kind: "test_run", result: "passed" }]);
  });

  it("대기가 아닌 작업 → 분류·테스트 모두 안 함", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "testing");
    const d = { ...deps(["src/math.ts"]), classifier: new FakeClassifier() };

    await expect(processRunThroughTests(d, runId)).resolves.toEqual({ outcome: "skipped" });
    expect(d.github.calls).toEqual([]);
    expect(await attemptsFor(pool, runId)).toEqual([]);
  });
});
