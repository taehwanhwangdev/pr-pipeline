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

/** 큐 등록 시간 상한 기본값(ms) [임시]. ENQUEUE_TIMEOUT_MS */
export const DEFAULT_ENQUEUE_TIMEOUT_MS = 2_000;

export interface WebhookServiceDeps {
  pool: pg.Pool;
  queue: RunQueue;
  allowedLogins: ReadonlySet<string>;
  log: (message: string, error: unknown) => void;
  /**
   * 큐 등록을 기다리는 상한(ms). 넘으면 등록 실패와 같게 본다: 로그만 남기고 응답(2xx)한다.
   * Redis가 응답하지 않아도 GitHub 응답 제한(10초) 안에 답하기 위해서다. 생략하면 DEFAULT_ENQUEUE_TIMEOUT_MS
   */
  enqueueTimeoutMs?: number;
}

export class EnqueueTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`큐 등록 시간 초과 (${String(timeoutMs)}ms)`);
    this.name = "EnqueueTimeoutError";
  }
}

/** 상한 안에 끝나지 않으면 EnqueueTimeoutError. 늦게 끝난 등록의 결과·오류는 버린다(성공해도 같은 작업 ID라 중복되지 않음) */
async function enqueueWithin(queue: RunQueue, runId: string, timeoutMs: number): Promise<void> {
  const pending = queue.enqueue(runId);
  pending.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new EnqueueTimeoutError(timeoutMs));
    }, timeoutMs);
  });
  try {
    await Promise.race([pending, timeout]);
  } finally {
    clearTimeout(timer);
  }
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
  // 실패·시간 초과(spec 1절 6): 작업은 대기로 남고 재조정 작업이 다시 등록한다. 응답은 그대로 2xx.
  let enqueued = false;
  if (runId !== null) {
    try {
      await enqueueWithin(deps.queue, runId, deps.enqueueTimeoutMs ?? DEFAULT_ENQUEUE_TIMEOUT_MS);
      enqueued = true;
    } catch (err) {
      deps.log(`큐 등록 실패 (run ${runId}). 재조정 작업이 다시 등록한다`, err);
    }
  }

  return { outcome: decision.outcome, duplicate, runId, enqueued };
}
