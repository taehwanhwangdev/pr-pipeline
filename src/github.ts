import { cp, mkdir } from "node:fs/promises";

// GitHub 연동 (spec 1절 한계·5·6절). 인터페이스 + 가짜 구현. 실제 구현은 github-http.ts.
// 가짜가 기본값이고, 실제 구현은 PIPELINE_MODE=real일 때만 쓴다(spec 7절).

/** 작업이 가리키는 PR 커밋 (pipeline_runs의 repo, pr_number, head_sha) */
export interface PullRequestRef {
  repo: string;
  prNumber: number;
  headSha: string;
}

/** 커밋 상태 값 (GitHub commit status API의 state) */
export type CommitState = "pending" | "success" | "failure" | "error";

/** 커밋 상태의 context. GitHub PR 화면에 이 이름으로 표시된다 */
export const COMMIT_STATUS_CONTEXT = "pr-pipeline";

export interface GithubClient {
  /** PR의 현재 head SHA (웹훅 도착 순서 역전 확인용, spec 1절 한계) */
  getPullRequestHead(repo: string, prNumber: number): Promise<string>;
  /** PR의 diff 텍스트 (unified diff) */
  getPullRequestDiff(repo: string, prNumber: number): Promise<string>;
  /** sha 시점의 소스를 tarball로 받아 destDir에 푼다. destDir는 없거나 비어 있어야 한다 */
  downloadSource(repo: string, sha: string, destDir: string): Promise<void>;
  /** sha에 커밋 상태를 표시한다. context는 COMMIT_STATUS_CONTEXT */
  setCommitStatus(repo: string, sha: string, state: CommitState, description: string): Promise<void>;
  /**
   * PR에서 바뀐 파일 경로 목록 (저장소 루트 기준 상대 경로, 예: "src/math.ts").
   * 테스트 단계(test-stage.ts)가 쓰는 기존 메서드. 커밋된 테스트가 이 이름·호출 기록에 기대므로 유지한다.
   */
  listChangedFiles(pr: PullRequestRef): Promise<string[]>;
}

export const DEFAULT_FAKE_CHANGED_FILES: readonly string[] = ["src/math.ts"];

export interface RecordedCommitStatus {
  repo: string;
  sha: string;
  state: CommitState;
  description: string;
  context: string;
}

/**
 * 가짜 GitHub: 정해 둔 값을 돌려주고 호출을 기록한다.
 * - 바뀐 파일: 생성자 또는 setChangedFiles(). setChangedFilesFor()로 정한 PR은 그 목록(가짜 모드 데모).
 *   listChangedFiles 호출은 calls에 기록
 * - head SHA: setHead()로 PR마다 정한다. 정하지 않은 PR은 조회가 실패한다(→ 워커는 그대로 진행).
 *   failHeadWith()로 모든 조회를 실패시킬 수 있다. 호출은 headCalls에 기록
 * - diff: 바뀐 파일 목록(PR별 목록이 있으면 그것)으로 만든 가짜 diff
 * - 소스: setSourceDir()로 정한 디렉터리를 destDir에 복사. 정하지 않으면 빈 destDir만 만든다
 * - 커밋 상태: commitStatuses에 기록
 */
export class FakeGithubClient implements GithubClient {
  readonly calls: PullRequestRef[] = [];
  readonly headCalls: { repo: string; prNumber: number }[] = [];
  readonly downloads: { repo: string; sha: string; destDir: string }[] = [];
  readonly commitStatuses: RecordedCommitStatus[] = [];
  private changedFiles: string[];
  private readonly changedFilesByPr = new Map<string, string[]>();
  private readonly heads = new Map<string, string>();
  private headFailure: Error | null = null;
  private sourceDir: string | null = null;

  constructor(changedFiles: readonly string[] = DEFAULT_FAKE_CHANGED_FILES) {
    this.changedFiles = [...changedFiles];
  }

  setChangedFiles(changedFiles: readonly string[]): void {
    this.changedFiles = [...changedFiles];
  }

  /** 이 PR만 바뀐 파일을 따로 정한다. 정하지 않은 PR은 setChangedFiles()의 목록 */
  setChangedFilesFor(repo: string, prNumber: number, changedFiles: readonly string[]): void {
    this.changedFilesByPr.set(prKey(repo, prNumber), [...changedFiles]);
  }

  setHead(repo: string, prNumber: number, sha: string): void {
    this.heads.set(prKey(repo, prNumber), sha);
  }

  failHeadWith(error: Error = new Error("fake github: head lookup failed")): void {
    this.headFailure = error;
  }

  setSourceDir(dir: string): void {
    this.sourceDir = dir;
  }

  getPullRequestHead(repo: string, prNumber: number): Promise<string> {
    this.headCalls.push({ repo, prNumber });
    if (this.headFailure !== null) return Promise.reject(this.headFailure);
    const sha = this.heads.get(prKey(repo, prNumber));
    if (sha === undefined) {
      return Promise.reject(new Error(`fake github: ${prKey(repo, prNumber)}의 head SHA를 정하지 않음`));
    }
    return Promise.resolve(sha);
  }

  /** 바뀐 파일 목록(PR별 목록이 있으면 그것)으로 만든다 */
  getPullRequestDiff(repo: string, prNumber: number): Promise<string> {
    const diff = this.changedFilesOf(repo, prNumber)
      .map((file) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old\n+new\n`)
      .join("");
    return Promise.resolve(diff);
  }

  async downloadSource(repo: string, sha: string, destDir: string): Promise<void> {
    this.downloads.push({ repo, sha, destDir });
    if (this.sourceDir === null) {
      await mkdir(destDir, { recursive: true });
      return;
    }
    await cp(this.sourceDir, destDir, { recursive: true });
  }

  setCommitStatus(repo: string, sha: string, state: CommitState, description: string): Promise<void> {
    this.commitStatuses.push({ repo, sha, state, description, context: COMMIT_STATUS_CONTEXT });
    return Promise.resolve();
  }

  listChangedFiles(pr: PullRequestRef): Promise<string[]> {
    this.calls.push({ ...pr });
    return Promise.resolve([...this.changedFilesOf(pr.repo, pr.prNumber)]);
  }

  private changedFilesOf(repo: string, prNumber: number): readonly string[] {
    return this.changedFilesByPr.get(prKey(repo, prNumber)) ?? this.changedFiles;
  }
}

function prKey(repo: string, prNumber: number): string {
  return `${repo}#${String(prNumber)}`;
}
