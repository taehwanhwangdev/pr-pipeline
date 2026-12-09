// GitHub 연동 (spec 5·6절). 지금은 인터페이스와 가짜 구현만 둔다.
// 실제 구현(diff 조회, head SHA 체크아웃, 커밋 상태)은 U5에서 추가한다.

/** 작업이 가리키는 PR 커밋 (pipeline_runs의 repo, pr_number, head_sha) */
export interface PullRequestRef {
  repo: string;
  prNumber: number;
  headSha: string;
}

export interface GithubClient {
  /** PR에서 바뀐 파일 경로 목록 (저장소 루트 기준 상대 경로, 예: "src/math.ts") */
  listChangedFiles(pr: PullRequestRef): Promise<string[]>;
}

export const DEFAULT_FAKE_CHANGED_FILES: readonly string[] = ["src/math.ts"];

/**
 * 가짜 GitHub: 정해 둔 바뀐 파일 목록을 돌려주고 호출을 기록한다.
 * 생성자 또는 setChangedFiles()로 목록을 바꾼다.
 */
export class FakeGithubClient implements GithubClient {
  readonly calls: PullRequestRef[] = [];
  private changedFiles: string[];

  constructor(changedFiles: readonly string[] = DEFAULT_FAKE_CHANGED_FILES) {
    this.changedFiles = [...changedFiles];
  }

  setChangedFiles(changedFiles: readonly string[]): void {
    this.changedFiles = [...changedFiles];
  }

  listChangedFiles(pr: PullRequestRef): Promise<string[]> {
    this.calls.push({ ...pr });
    return Promise.resolve([...this.changedFiles]);
  }
}
