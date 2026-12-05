import type { NewDelivery } from "../repositories/webhook-repository.js";

// 처리 결과 결정 (spec 1절 3·4, 7절). SQL을 실행하기 전에 코드에서만 판단한다.

const TARGET_EVENT = "pull_request";
const TARGET_ACTIONS: ReadonlySet<string> = new Set(["opened", "synchronize", "reopened"]);

export interface PrTarget {
  repo: string;
  prNumber: number;
  headSha: string;
}

export type WebhookDecision =
  | { outcome: "accepted"; delivery: NewDelivery; target: PrTarget }
  | { outcome: "ignored_event" | "blocked_filter"; delivery: NewDelivery };

export interface WebhookInput {
  deliveryId: string;
  event: string;
  payload: unknown;
}

/** 서명은 맞지만 처리 대상 이벤트의 본문 구조가 예상과 다를 때. 라우터가 400으로 바꾼다. */
export class InvalidPayloadError extends Error {
  override readonly name = "InvalidPayloadError";
}

export function decideWebhook(input: WebhookInput, allowedLogins: ReadonlySet<string>): WebhookDecision {
  const { deliveryId, event, payload } = input;
  if (!isRecord(payload)) throw new InvalidPayloadError("본문이 JSON 객체가 아닙니다");

  const action = str(payload.action);
  const pr = record(payload.pull_request);
  const base = {
    deliveryId,
    event,
    action,
    repo: str(record(record(pr?.base)?.repo)?.full_name) ?? str(record(payload.repository)?.full_name),
    prNumber: int(pr?.number),
    headSha: str(record(pr?.head)?.sha),
    sender: str(record(payload.sender)?.login),
    prAuthor: str(record(pr?.user)?.login),
  };

  if (event !== TARGET_EVENT || action === null || !TARGET_ACTIONS.has(action)) {
    return { outcome: "ignored_event", delivery: { ...base, outcome: "ignored_event" } };
  }

  // 여기부터는 처리 대상 이벤트: 판단에 필요한 칸이 빠져 있으면 거부한다.
  const head = record(pr?.head);
  if (pr === null || head === null || !("repo" in head)) {
    throw new InvalidPayloadError("pull_request.head가 없습니다");
  }
  const { repo, prNumber, headSha, sender, prAuthor } = base;
  if (repo === null || prNumber === null || headSha === null || sender === null || prAuthor === null) {
    throw new InvalidPayloadError("pull_request 필수 칸이 없습니다");
  }
  // head.repo는 fork 저장소가 지워지면 null이 된다. null도 fork로 본다.
  const headRepo = str(record(head.repo)?.full_name);
  const isFork = headRepo === null || headRepo !== repo;
  const bothAllowed =
    allowedLogins.has(sender.toLowerCase()) && allowedLogins.has(prAuthor.toLowerCase());

  if (isFork || !bothAllowed) {
    return { outcome: "blocked_filter", delivery: { ...base, outcome: "blocked_filter" } };
  }
  return {
    outcome: "accepted",
    delivery: { ...base, outcome: "accepted" },
    target: { repo, prNumber, headSha },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function int(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}
