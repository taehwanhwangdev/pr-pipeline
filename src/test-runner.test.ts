import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROOMY_TIMEOUT_MS, SAMPLE_REPO_DIR, SHORT_TIMEOUT_MS } from "../test/helpers/sample-repo.js";
import { NodeTestRunner, UnsafeTestPathError } from "./test-runner.js";

// 테스트 실행 (spec 5절): 샘플 저장소에서 node --test를 실제로 실행한다.

function runner(timeoutMs = ROOMY_TIMEOUT_MS, outputTailChars?: number): NodeTestRunner {
  return new NodeTestRunner({
    repoDir: SAMPLE_REPO_DIR,
    timeoutMs,
    ...(outputTailChars === undefined ? {} : { outputTailChars }),
  });
}

describe("NodeTestRunner.run", () => {
  it("통과하는 테스트 → passed, 종료 코드 0, 시각·소요 시간 기록", async () => {
    const outcome = await runner().run({ mode: "selected", testFiles: ["src/math.test.ts", "src/strings.test.ts"] });

    expect(outcome.result).toBe("passed");
    expect(outcome.exitCode).toBe(0);
    expect(outcome.outputTail).toContain("clamp");
    expect(outcome.durationMs).toBeGreaterThanOrEqual(0);
    expect(outcome.finishedAt.getTime()).toBeGreaterThanOrEqual(outcome.startedAt.getTime());
  });

  it("실패하는 테스트 → failed, 종료 코드 0이 아님, 출력에 실패 내용", async () => {
    const outcome = await runner().run({ mode: "selected", testFiles: ["src/discount.test.ts"] });

    expect(outcome.result).toBe("failed");
    expect(outcome.exitCode).not.toBe(0);
    expect(outcome.outputTail).toContain("applyDiscount");
  });

  it("T5 제한 시간 초과 → 프로세스(하위 프로세스 포함)를 종료하고 timed_out", async () => {
    const outcome = await runner(SHORT_TIMEOUT_MS).run({ mode: "selected", testFiles: ["src/slow.test.ts"] });

    expect(outcome.result).toBe("timed_out");
    expect(outcome.exitCode).toBeNull();
    expect(outcome.signal).toBe("SIGKILL");
    // close는 출력 파이프가 모두 닫혀야 온다. 파일별 하위 프로세스가 살아 있으면 약 3초를 기다리게 된다
    expect(outcome.durationMs).toBeLessThan(2000);
  });

  it("전체 실행 → 이름 규칙(*.test.ts)에 맞는 파일 전부 (실패 테스트가 있어서 failed)", async () => {
    const outcome = await runner().run({ mode: "all" });

    expect(outcome.result).toBe("failed");
    for (const name of ["clamp", "slugify", "applyDiscount", "slowDouble"]) {
      expect(outcome.outputTail).toContain(name);
    }
  }, 30_000);

  it("출력은 끝부분만 정해진 길이로 남긴다", async () => {
    const outcome = await runner(ROOMY_TIMEOUT_MS, 200).run({ mode: "selected", testFiles: ["src/discount.test.ts"] });

    // 전체 출력은 200자보다 길다. 앞부분(실행 시작 표시 ▶·✖ 줄)은 잘리고 끝부분(실패 상세)만 남는다
    expect(outcome.outputTail).toHaveLength(200);
    expect(outcome.outputTail).toContain("expected: 180");
  });

  it("빈 선정 목록은 거부 (node --test가 기본 패턴으로 전체를 돌리는 것을 막음)", async () => {
    await expect(runner().run({ mode: "selected", testFiles: [] })).rejects.toThrow();
  });
});

describe("샘플 저장소 밖 경로 → 거부 (프로세스를 띄우지 않음)", () => {
  let outsideDir: string;

  beforeAll(() => {
    outsideDir = mkdtempSync(path.join(tmpdir(), "pr-pipeline-outside-"));
    writeFileSync(path.join(outsideDir, "evil.test.ts"), "throw new Error('should never run');\n");
  });

  afterAll(() => {
    rmSync(outsideDir, { recursive: true, force: true });
  });

  it.each([
    ["상위 폴더(..)", "../outside.test.ts"],
    ["중간에 ..", "src/../../outside.test.ts"],
    ["절대 경로", "/etc/passwd"],
    ["glob 문자", "src/*.test.ts"],
    ["저장소 루트 자체", "."],
  ])("%s: %s", async (_label, file) => {
    await expect(runner().run({ mode: "selected", testFiles: ["src/math.test.ts", file] })).rejects.toBeInstanceOf(
      UnsafeTestPathError,
    );
  });

  it("실제로 있는 저장소 밖 파일(절대 경로·상대 경로)", async () => {
    const evil = path.join(outsideDir, "evil.test.ts");
    const relative = path.relative(SAMPLE_REPO_DIR, evil);

    await expect(runner().run({ mode: "selected", testFiles: [evil] })).rejects.toBeInstanceOf(UnsafeTestPathError);
    await expect(runner().run({ mode: "selected", testFiles: [relative] })).rejects.toBeInstanceOf(UnsafeTestPathError);
    expect(runner().hasFile(relative)).toBe(false);
  });

  it("저장소 안의 심볼릭 링크가 밖을 가리킴", async () => {
    const repo = mkdtempSync(path.join(tmpdir(), "pr-pipeline-repo-"));
    try {
      symlinkSync(path.join(outsideDir, "evil.test.ts"), path.join(repo, "link.test.ts"));
      const linked = new NodeTestRunner({ repoDir: repo, timeoutMs: ROOMY_TIMEOUT_MS });

      await expect(linked.run({ mode: "selected", testFiles: ["link.test.ts"] })).rejects.toBeInstanceOf(
        UnsafeTestPathError,
      );
      expect(linked.hasFile("link.test.ts")).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("NodeTestRunner.hasFile", () => {
  it("저장소 안의 일반 파일만 true", () => {
    const r = runner();
    expect(r.hasFile("src/math.test.ts")).toBe(true);
    expect(r.hasFile("src/constants.test.ts")).toBe(false);
    expect(r.hasFile("src")).toBe(false);
    expect(r.hasFile("../sample-repo/src/math.test.ts")).toBe(true);
    expect(r.hasFile("../ping.json")).toBe(false);
  });
});
