// 큐에는 작업 ID만 넣는다. 상태의 기준 데이터는 PostgreSQL (spec 0절, 3절).
// 실제 구현(BullMQ)은 U3에서 추가한다.

export interface RunQueue {
  /** pipeline_runs.id를 큐에 등록한다. 큐 작업 ID는 jobIdForRun(runId). */
  enqueue(runId: string): Promise<void>;
}

/** BullMQ는 숫자만으로 된 작업 ID를 쓸 수 없으므로 접두어를 붙인다. */
export function jobIdForRun(runId: string): string {
  return `run-${runId}`;
}

/**
 * 가짜 큐: 등록 호출을 순서대로 기록한다. failWith()로 등록이 실패하게 만들 수 있다.
 * 같은 ID 중복 무시(BullMQ 동작)는 흉내 내지 않는다. 호출 횟수를 그대로 확인하기 위해서다.
 */
export class FakeRunQueue implements RunQueue {
  readonly jobIds: string[] = [];
  private failure: Error | null = null;

  failWith(error: Error = new Error("fake queue: enqueue failed")): void {
    this.failure = error;
  }

  succeed(): void {
    this.failure = null;
  }

  enqueue(runId: string): Promise<void> {
    if (this.failure !== null) return Promise.reject(this.failure);
    this.jobIds.push(jobIdForRun(runId));
    return Promise.resolve();
  }
}
