import type pg from "pg";
import { withTransaction } from "../db.js";
import type { GithubClient, PullRequestRef } from "../github.js";
import type { RunQueue } from "../queue.js";
import {
  acquirePrLock,
  insertRunIfAbsent,
  supersedeOtherActiveRuns,
} from "../repositories/webhook-repository.js";

// 웹훅 도착 순서 역전 대응 (spec 1절 한계, 결정 C).
// 옛 커밋의 웹훅이 늦게 와서 최신 작업을 밀어냈을 수 있으므로, 워커가 분류로 넘어가기 전에
// PR의 실제 head를 확인한다. 다르면 웹훅 수신과 같은 순서(잠금 → 밀어냄 → 새 작업)로 진짜 head의 작업을 세운다.

export interface HeadCheckDeps {
  pool: pg.Pool;
  github: GithubClient;
  /** 새 작업 등록용. 없으면 등록하지 않고 대기로 둔다(재조정 작업이 등록) */
  queue?: RunQueue;
  log: (message: string) => void;
}

export type HeadCheckResult =
  /** 진짜 head와 같음 → 그대로 진행 */
  | { outcome: "current" }
  /** 조회 실패 → 로그만 남기고 그대로 진행 */
  | { outcome: "lookup_failed" }
  /**
   * 진짜 head와 다름 → 지금 작업은 밀려남(또는 이미 끝남), 손 뗀다.
   * newRunId: 진짜 head로 새로 만든 작업. 같은 코드의 작업이 이미 있으면(진행 중·승인됨 등) null
   */
  | { outcome: "stale"; headSha: string; newRunId: string | null; enqueued: boolean };

export async function checkPullRequestHead(deps: HeadCheckDeps, runId: string, ref: PullRequestRef): Promise<HeadCheckResult> {
  // 트랜잭션 밖에서 조회한다(네트워크를 기다리는 동안 잠금을 잡지 않음)
  let headSha: string;
  try {
    headSha = await deps.github.getPullRequestHead(ref.repo, ref.prNumber);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    deps.log(`run ${runId}: PR head 조회 실패, 확인 없이 그대로 진행 (${reason})`);
    return { outcome: "lookup_failed" };
  }
  if (headSha === ref.headSha) return { outcome: "current" };

  // 웹훅 수신(webhook-service.ts)과 같은 순서·같은 SQL 함수. 지금 작업도 head_sha가 다르므로 여기서 밀려난다.
  const newRunId = await withTransaction(deps.pool, async (client) => {
    await acquirePrLock(client, ref.repo, ref.prNumber);
    await supersedeOtherActiveRuns(client, ref.repo, ref.prNumber, headSha);
    return insertRunIfAbsent(client, ref.repo, ref.prNumber, headSha);
  });

  let enqueued = false;
  if (newRunId !== null) {
    // 커밋한 뒤에 등록한다. 실패해도 새 작업은 대기로 남고 재조정 작업이 등록한다.
    if (deps.queue === undefined) {
      deps.log(`run ${newRunId}: 큐가 주어지지 않아 등록하지 않음. 재조정 작업이 등록한다`);
    } else {
      try {
        await deps.queue.enqueue(newRunId);
        enqueued = true;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        deps.log(`run ${newRunId}: 큐 등록 실패, 재조정 작업이 다시 등록한다 (${reason})`);
      }
    }
  }
  deps.log(
    `run ${runId}: PR head가 ${headSha.slice(0, 7)}로 바뀌어 있어 손 뗌` +
      (newRunId === null ? " (같은 코드의 작업이 이미 있음)" : ` → 새 작업 ${newRunId}`),
  );
  return { outcome: "stale", headSha, newRunId, enqueued };
}
