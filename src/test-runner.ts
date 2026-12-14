import { spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 테스트 실행 (spec 5절): 저장소 폴더에서 Node 내장 테스트 러너(node --test)를 하위 프로세스로 실행한다.
// 폴더는 부르는 쪽이 정한다: 가짜 모드는 샘플 저장소(test/fixtures/sample-repo), 실제 모드는 작업마다
// downloadSource로 받은 임시 폴더(services/test-workspace.ts).
//
// 안전 장치
// - 셸을 거치지 않는다: spawn(실행 파일, 인자 배열). 파일 이름이 셸에 해석되지 않는다
// - 파일 경로는 저장소 폴더 안의 상대 경로만 받는다(.., 절대 경로, 밖을 가리키는 심볼릭 링크 거부).
//   인자로는 절대 경로를 넘기므로 "-"로 시작하는 이름이 node 옵션으로 해석되지 않는다
// - node --test는 인자를 glob으로 해석하므로 glob 문자가 든 경로도 거부한다
// - 하위 프로세스에는 최소 환경 변수만 넘긴다(DB 주소·토큰 등 워커의 비밀 값을 테스트 코드에 노출하지 않음)

export type TestRunResult = "passed" | "failed" | "timed_out";

/** 실행할 테스트: 고른 파일들, 또는 전체 */
export type TestRunTarget = { mode: "selected"; testFiles: readonly string[] } | { mode: "all" };

export interface TestRunOutcome {
  result: TestRunResult;
  /** 프로세스 종료 코드. 신호로 끝났으면(시간 초과 등) null */
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** 표준 출력·오류를 합친 것의 끝부분 (최대 outputTailChars 글자) */
  outputTail: string;
  startedAt: Date;
  finishedAt: Date;
  durationMs: number;
  /**
   * 실패한 테스트가 든 파일(저장소 폴더 기준 상대 경로, 정렬). 실패 시 재실행 대상(spec 5절).
   * 알아내지 못했으면(시간 초과로 종료 등) 빈 배열. 가짜 러너는 생략할 수 있다
   */
  failedTestFiles?: string[];
}

export interface TestRunner {
  /** 저장소 폴더 안에 있는 일반 파일이면 true. 폴더 밖 경로는 항상 false */
  hasFile(relativePath: string): boolean;
  /** 폴더 밖 경로가 하나라도 있으면 실행하지 않고 UnsafeTestPathError로 거부한다 */
  run(target: TestRunTarget): Promise<TestRunOutcome>;
}

export class UnsafeTestPathError extends Error {
  constructor(
    readonly testPath: string,
    reason: string,
  ) {
    super(`테스트 경로 거부(${reason}): ${testPath}`);
    this.name = "UnsafeTestPathError";
  }
}

/** 저장할 출력 끝부분 길이 기본값 (글자 수) */
export const DEFAULT_OUTPUT_TAIL_CHARS = 4000;

/** 전체 실행할 때 node --test에 넘기는 패턴. 이름 규칙(x.test.ts)과 같다. node_modules는 node가 제외한다 */
export const ALL_TESTS_PATTERN = "**/*.test.ts";

const GLOB_CHARS = /[*?[\]{}!]/;

/** 실패한 파일을 모으는 reporter. src(vitest)에서는 .ts를 node가 타입만 지우고 불러오고, dist에서는 .js */
const FAILED_FILES_REPORTER = fileURLToPath(
  new URL(import.meta.url.endsWith(".ts") ? "./failed-files-reporter.ts" : "./failed-files-reporter.js", import.meta.url),
);

export interface NodeTestRunnerOptions {
  /** 테스트를 실행할 저장소 폴더 (절대 경로 권장) */
  repoDir: string;
  /** 제한 시간(ms). 넘으면 프로세스 그룹을 종료하고 timed_out */
  timeoutMs: number;
  outputTailChars?: number;
}

export class NodeTestRunner implements TestRunner {
  private readonly repoDir: string;
  private readonly timeoutMs: number;
  private readonly outputTailChars: number;

  constructor(options: NodeTestRunnerOptions) {
    this.repoDir = realpathSync(path.resolve(options.repoDir));
    this.timeoutMs = options.timeoutMs;
    this.outputTailChars = options.outputTailChars ?? DEFAULT_OUTPUT_TAIL_CHARS;
  }

  hasFile(relativePath: string): boolean {
    try {
      return statSync(this.resolveInside(relativePath)).isFile();
    } catch {
      return false;
    }
  }

  async run(target: TestRunTarget): Promise<TestRunOutcome> {
    const fileArgs =
      target.mode === "all" ? [ALL_TESTS_PATTERN] : target.testFiles.map((file) => this.resolveInside(file));
    if (target.mode === "selected" && fileArgs.length === 0) {
      // 빈 목록이면 node --test가 기본 패턴으로 전체를 돌린다. 의도와 다르므로 막는다
      throw new Error("실행할 테스트 파일이 없습니다 (전체 실행은 mode: all)");
    }
    // reporter 출력 파일은 저장소 폴더 밖 임시 폴더에 둔다(테스트 대상 파일과 섞이지 않게)
    const reportDir = await mkdtemp(path.join(tmpdir(), "pr-pipeline-report-"));
    const reportFile = path.join(reportDir, "failed-files.txt");
    try {
      const outcome = await this.spawnNodeTest([
        "--test",
        "--test-reporter=spec",
        "--test-reporter-destination=stdout",
        `--test-reporter=${FAILED_FILES_REPORTER}`,
        `--test-reporter-destination=${reportFile}`,
        ...fileArgs,
      ]);
      outcome.failedTestFiles = outcome.result === "failed" ? await this.readFailedFiles(reportFile) : [];
      return outcome;
    } finally {
      await rm(reportDir, { recursive: true, force: true });
    }
  }

  /** reporter가 낸 절대 경로 → 저장소 폴더 안 상대 경로. 밖이거나 읽을 수 없으면 뺀다 */
  private async readFailedFiles(reportFile: string): Promise<string[]> {
    let text: string;
    try {
      text = await readFile(reportFile, "utf8");
    } catch {
      return [];
    }
    const files = new Set<string>();
    for (const line of text.split("\n")) {
      if (line === "") continue;
      const absolute = line.startsWith("file:") ? fileURLToPath(line) : line;
      if (!isInside(this.repoDir, absolute)) continue;
      files.add(path.relative(this.repoDir, absolute).split(path.sep).join("/"));
    }
    return [...files].sort();
  }

  /** 저장소 폴더 안의 절대 경로로 바꾼다. 밖을 가리키면 UnsafeTestPathError */
  private resolveInside(relativePath: string): string {
    if (relativePath === "" || relativePath.includes("\0")) {
      throw new UnsafeTestPathError(relativePath, "빈 경로 또는 NUL 문자");
    }
    if (path.isAbsolute(relativePath)) throw new UnsafeTestPathError(relativePath, "절대 경로");
    if (GLOB_CHARS.test(relativePath)) throw new UnsafeTestPathError(relativePath, "glob 문자");

    const resolved = path.resolve(this.repoDir, relativePath);
    if (!isInside(this.repoDir, resolved)) throw new UnsafeTestPathError(relativePath, "저장소 폴더 밖");

    // 심볼릭 링크가 밖을 가리키는 경우. 없는 파일이면 realpath가 실패하므로 위의 문자열 검사로 충분하다
    let real: string;
    try {
      real = realpathSync(resolved);
    } catch {
      return resolved;
    }
    if (!isInside(this.repoDir, real)) throw new UnsafeTestPathError(relativePath, "저장소 폴더 밖을 가리키는 링크");
    return resolved;
  }

  private spawnNodeTest(args: string[]): Promise<TestRunOutcome> {
    const startedAt = new Date();
    const started = performance.now();

    return new Promise<TestRunOutcome>((resolve, reject) => {
      const child = spawn(process.execPath, args, {
        cwd: this.repoDir,
        shell: false,
        // 새 프로세스 그룹: node --test가 띄운 파일별 하위 프로세스까지 한 번에 종료하기 위해
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: minimalEnv(),
      });

      let tail = "";
      const append = (chunk: Buffer): void => {
        tail = (tail + chunk.toString("utf8")).slice(-this.outputTailChars);
      };
      child.stdout.on("data", append);
      child.stderr.on("data", append);

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup(child.pid, () => child.kill("SIGKILL"));
      }, this.timeoutMs);

      child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });

      // exit가 아니라 close: 출력 파이프까지 닫혀야(하위 프로세스가 모두 끝나야) 끝난 것으로 본다
      child.once("close", (exitCode, signal) => {
        clearTimeout(timer);
        const durationMs = Math.round(performance.now() - started);
        resolve({
          result: timedOut ? "timed_out" : exitCode === 0 ? "passed" : "failed",
          exitCode,
          signal,
          outputTail: tail,
          startedAt,
          finishedAt: new Date(startedAt.getTime() + durationMs),
          durationMs,
        });
      });
    });
  }
}

function isInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
  );
}

function minimalEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NODE_ENV: "test", NO_COLOR: "1" };
  if (process.env.PATH !== undefined) env.PATH = process.env.PATH;
  return env;
}

/** 프로세스 그룹 전체에 SIGKILL. 그룹 종료가 안 되면(이미 끝남 등) fallback */
function killGroup(pid: number | undefined, fallback: () => void): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    fallback();
  }
}
