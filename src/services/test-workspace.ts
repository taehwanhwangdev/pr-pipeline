import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { GithubClient, PullRequestRef } from "../github.js";
import { NodeTestRunner, type TestRunner } from "../test-runner.js";

// 테스트를 실행할 소스 폴더 (spec 5절 "PR head SHA를 체크아웃해서 하위 프로세스로 실행").
// 실제 모드: 작업마다 임시 폴더를 만들어 downloadSource(head SHA)로 받고, 끝나면(실패·예외여도) 지운다.
// 가짜 모드: 워커가 넘긴 고정 러너(샘플 저장소)를 그대로 쓴다(이 모듈을 쓰지 않음).

export interface TestWorkspace {
  /** 이 폴더에서 테스트 선정(hasFile)·실행을 한다 */
  runner: TestRunner;
  /** 폴더 정리. 실패해도 던지지 않는다 */
  dispose(): Promise<void>;
}

export type TestWorkspaceProvider = (ref: PullRequestRef) => Promise<TestWorkspace>;

export interface DownloadedSourceOptions {
  github: GithubClient;
  /** 테스트 실행 제한 시간(ms) */
  timeoutMs: number;
  /** 임시 폴더를 만들 곳. 생략하면 OS 임시 폴더 */
  tmpRoot?: string;
  log?: (message: string) => void;
}

/** 임시 폴더 이름 앞부분 (정리 확인·수동 청소용) */
export const WORKSPACE_PREFIX = "pr-pipeline-run-";

/** 실제 모드: 받은 소스 폴더에서 테스트한다 */
export function downloadedSourceWorkspace(options: DownloadedSourceOptions): TestWorkspaceProvider {
  return async (ref) => {
    const dir = await mkdtemp(path.join(options.tmpRoot ?? tmpdir(), WORKSPACE_PREFIX));
    const dispose = async (): Promise<void> => {
      try {
        await rm(dir, { recursive: true, force: true });
      } catch (err) {
        options.log?.(`임시 폴더 삭제 실패 ${dir}: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    try {
      // mkdtemp가 만든 빈 폴더에 푼다(downloadSource는 없거나 빈 폴더를 받는다)
      await options.github.downloadSource(ref.repo, ref.headSha, dir);
      return { runner: new NodeTestRunner({ repoDir: dir, timeoutMs: options.timeoutMs }), dispose };
    } catch (err) {
      await dispose();
      throw err;
    }
  };
}
