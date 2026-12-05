import type pg from "pg";
import { withTransaction } from "../db.js";
import type { RunQueue } from "../queue.js";
import {
  acquirePrLock,
  insertDelivery,
  insertRunIfAbsent,
  supersedeOtherActiveRuns,
  type DeliveryOutcome,
} from "../repositories/webhook-repository.js";
import { decideWebhook, type WebhookInput } from "./webhook-decision.js";

// 웹훅 수신 흐름 (spec 1절 5·6). 트랜잭션 경계는 여기서 정한다.

export interface WebhookServiceDeps {
  pool: pg.Pool;
  queue: RunQueue;
  allowedLogins: ReadonlySet<string>;
  log: (message: string, error: unknown) => void;
}

export interface ReceiveWebhookResult {
  outcome: DeliveryOutcome;
  /** 같은 전달 ID를 이미 처리했음 */
  duplicate: boolean;
  /** 이번에 새로 만든 작업 id. 만들지 않았으면 null */
  runId: string | null;
  /** 큐 등록 성공 여부. 실패해도 작업은 queued로 남고 재조정 작업이 다시 등록한다 (U4) */
  enqueued: boolean;
}

export async function receiveWebhook(
  deps: WebhookServiceDeps,
  input: WebhookInput,
): Promise<ReceiveWebhookResult> {
  const decision = decideWebhook(input, deps.allowedLogins);

  const { duplicate, runId } = await withTransaction(deps.pool, async (client) => {
    if (decision.outcome !== "accepted") {
      // 대상 밖 이벤트·보안 필터 차단: 기록만 남긴다. 작업을 건드리지 않으므로 잠금도 없다.
      const inserted = await insertDelivery(client, decision.delivery);
      return { duplicate: !inserted, runId: null };
    }

    const { repo, prNumber, headSha } = decision.target;
    await acquirePrLock(client, repo, prNumber);
    if (!(await insertDelivery(client, decision.delivery))) {
      // 중복 전달: 바꾼 것이 없으니 그대로 커밋하고 2xx
      return { duplicate: true, runId: null };
    }
    // 새 작업을 만들었는지와 상관없이 항상 실행 (spec 1절 5-3)
    await supersedeOtherActiveRuns(client, repo, prNumber, headSha);
    return { duplicate: false, runId: await insertRunIfAbsent(client, repo, prNumber, headSha) };
  });

  // 커밋한 뒤에만 큐에 넣는다. 커밋 전에 넣으면 워커가 아직 보이지 않는 작업을 받을 수 있다.
  let enqueued = false;
  if (runId !== null) {
    try {
      await deps.queue.enqueue(runId);
      enqueued = true;
    } catch (err) {
      deps.log(`큐 등록 실패 (run ${runId}). 재조정 작업이 다시 등록한다`, err);
    }
  }

  return { outcome: decision.outcome, duplicate, runId, enqueued };
}
