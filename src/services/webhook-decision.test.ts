import { describe, expect, it } from "vitest";
import { loadFixture, pullRequestPayload, sha } from "../../test/helpers/github.js";
import { InvalidPayloadError, decideWebhook } from "./webhook-decision.js";

const allowed = new Set(["me"]);
const repo = "me/sample";

function decide(event: string, payload: unknown) {
  return decideWebhook({ deliveryId: "d-1", event, payload }, allowed);
}

describe("decideWebhook", () => {
  it.each(["opened", "synchronize", "reopened"])("pull_request %s, 허용 계정, 같은 저장소 → accepted", (action) => {
    const decision = decide("pull_request", pullRequestPayload({ repo, headSha: sha("a"), action, prNumber: 7 }));
    expect(decision).toEqual({
      outcome: "accepted",
      target: { repo, prNumber: 7, headSha: sha("a") },
      delivery: {
        deliveryId: "d-1",
        event: "pull_request",
        action,
        repo,
        prNumber: 7,
        headSha: sha("a"),
        sender: "me",
        prAuthor: "me",
        outcome: "accepted",
      },
    });
  });

  it.each(["closed", "edited", "labeled"])("pull_request %s → ignored_event", (action) => {
    expect(decide("pull_request", pullRequestPayload({ repo, headSha: sha("a"), action })).outcome).toBe(
      "ignored_event",
    );
  });

  it("다른 이벤트 → ignored_event, 있는 칸만 기록", () => {
    const decision = decide("ping", loadFixture("ping.json"));
    expect(decision.outcome).toBe("ignored_event");
    expect(decision.delivery).toMatchObject({ event: "ping", action: null, repo, sender: "me", prNumber: null });
  });

  it("이벤트 필터가 보안 필터보다 먼저: 비허용 계정의 closed → ignored_event", () => {
    const payload = pullRequestPayload({ repo, headSha: sha("a"), action: "closed", sender: "x", author: "x" });
    expect(decide("pull_request", payload).outcome).toBe("ignored_event");
  });

  it.each([
    ["fork", { headRepo: "stranger/sample" }],
    ["head.repo = null", { headRepo: null }],
    ["sender만 허용", { author: "stranger" }],
    ["작성자만 허용", { sender: "stranger" }],
  ])("%s → blocked_filter", (_name, options) => {
    expect(decide("pull_request", pullRequestPayload({ repo, headSha: sha("a"), ...options })).outcome).toBe(
      "blocked_filter",
    );
  });

  it("허용 목록이 비어 있으면 모두 차단", () => {
    const decision = decideWebhook(
      { deliveryId: "d", event: "pull_request", payload: pullRequestPayload({ repo, headSha: sha("a") }) },
      new Set(),
    );
    expect(decision.outcome).toBe("blocked_filter");
  });

  it("본문이 객체가 아님 → InvalidPayloadError", () => {
    expect(() => decide("pull_request", [])).toThrow(InvalidPayloadError);
    expect(() => decide("pull_request", "x")).toThrow(InvalidPayloadError);
  });

  it("대상 이벤트인데 필수 칸 없음 → InvalidPayloadError", () => {
    const payload = pullRequestPayload({ repo, headSha: sha("a") }) as unknown as {
      pull_request: { head: Record<string, unknown> };
    };
    delete payload.pull_request.head.sha;
    expect(() => decide("pull_request", payload)).toThrow(InvalidPayloadError);
  });
});
