/* eslint-disable @typescript-eslint/no-unused-vars -- 직접 작성 전 스텁. 본문을 작성하면 이 줄을 지운다. */
import type pg from "pg";

// 웹훅 멱등 처리 SQL (spec 1절 5). CLAUDE.md 규칙 4: 본문은 직접 작성한다.
// 네 함수 모두 서비스가 연 트랜잭션 안에서 같은 client로 호출된다.

/** webhook_deliveries.outcome CHECK와 같은 값 */
export type DeliveryOutcome = "accepted" | "ignored_event" | "blocked_filter";

/** webhook_deliveries 한 줄. 대상이 아닌 이벤트는 PR 관련 칸이 null일 수 있다. */
export interface NewDelivery {
  deliveryId: string;
  event: string;
  action: string | null;
  repo: string | null;
  prNumber: number | null;
  headSha: string | null;
  sender: string | null;
  prAuthor: string | null;
  outcome: DeliveryOutcome;
}

// TODO(직접 작성): 저장소 + PR 번호로 만든 키로 트랜잭션 단위 권고 잠금(pg_advisory_xact_lock)을 잡는다.
// 커밋·롤백 때 자동으로 풀린다. 같은 PR의 웹훅은 한 번에 하나씩, 다른 PR끼리는 서로 기다리지 않게.
export function acquirePrLock(client: pg.ClientBase, repo: string, prNumber: number): Promise<void> {
  throw new Error("not implemented");
}

// TODO(직접 작성): 알림 기록 저장. 전달 ID(delivery_id PK)가 이미 있으면 아무것도 바꾸지 않는다.
// 새로 저장했으면 true, 중복이면 false.
export function insertDelivery(client: pg.ClientBase, delivery: NewDelivery): Promise<boolean> {
  throw new Error("not implemented");
}

// TODO(직접 작성): 같은 PR에서 head_sha가 이번 headSha와 다른, 끝나지 않은 작업을 전부 superseded로 바꾼다
// (상태 변경 시각 갱신). 끝 상태: approved, rejected, failed, superseded. 바꾼 줄 수를 돌려준다.
export function supersedeOtherActiveRuns(
  client: pg.ClientBase,
  repo: string,
  prNumber: number,
  headSha: string,
): Promise<number> {
  throw new Error("not implemented");
}

// TODO(직접 작성): (repo, pr_number, head_sha)로 queued 작업 저장. 밀려남이 아닌 같은 코드의 작업이 이미 있으면
// 만들지 않는다(부분 유니크 인덱스 pipeline_runs_repo_pr_sha_active_key, ON CONFLICT에 인덱스 조건 지정).
// 새 작업 id(bigint → string), 이미 있으면 null.
export function insertRunIfAbsent(
  client: pg.ClientBase,
  repo: string,
  prNumber: number,
  headSha: string,
): Promise<string | null> {
  throw new Error("not implemented");
}
