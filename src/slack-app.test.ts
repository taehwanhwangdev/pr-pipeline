import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { insertRunWithStatus, runStatus } from "../test/helpers/db.js";
import { uniqueRepo } from "../test/helpers/github.js";
import { FakeGithubClient } from "./github.js";
import { buildApprovalMessage, type ApprovalMessage } from "./services/approval-message.js";
import { decideApproval, FORBIDDEN_MESSAGE, NOT_AWAITING_MESSAGE } from "./services/approval-service.js";
import { handleApprovalButton, type ButtonClick, type ButtonResponder, type DecideFn } from "./slack-app.js";

// Slack 버튼 처리 (spec 6절 A1~A4): Slack 요청에서 뽑은 값 → 결정 → 응답. 실제 Slack 연결은 없다.

const ALLOWED_USER = "UALLOWED1";

let pool: pg.Pool;
let github: FakeGithubClient;
let decide: DecideFn;

beforeAll(() => {
  pool = new pg.Pool({ connectionString: inject("testDatabaseUrl"), max: 5 });
  github = new FakeGithubClient();
  decide = (request) =>
    decideApproval({ pool, github, log: () => undefined, allowedSlackUserIds: new Set([ALLOWED_USER]) }, request);
});

afterAll(async () => {
  await pool.end();
});

class RecordingResponder implements ButtonResponder {
  readonly ephemerals: string[] = [];
  readonly replaced: ApprovalMessage[] = [];
  ephemeral(text: string): Promise<void> {
    this.ephemerals.push(text);
    return Promise.resolve();
  }
  replaceOriginal(message: ApprovalMessage): Promise<void> {
    this.replaced.push(message);
    return Promise.resolve();
  }
}

function click(runId: string, userId: string, decision: ButtonClick["decision"] = "approved"): ButtonClick {
  const original = buildApprovalMessage({
    runId,
    repo: "me/sample",
    prNumber: 1,
    headSha: "a".repeat(40),
    deepAnalysis: null,
    test: null,
    followUpMarks: [],
    rootCause: null,
    skipReasons: [],
  });
  return { runId, userId, decision, originalBlocks: original.blocks };
}

describe("handleApprovalButton", () => {
  it("A1 허용되지 않은 사용자 → 그 사람에게만 보이는 거부 응답, 메시지·상태 그대로", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "awaiting_approval");
    const responder = new RecordingResponder();

    await handleApprovalButton(decide, click(runId, "USTRANGER"), responder);

    expect(responder.ephemerals).toEqual([FORBIDDEN_MESSAGE]);
    expect(responder.replaced).toHaveLength(0);
    expect((await runStatus(pool, runId)).status).toBe("awaiting_approval");
  });

  it("A2 밀려난 작업 → '새 커밋으로 무효…' 응답", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "superseded");
    const responder = new RecordingResponder();

    await handleApprovalButton(decide, click(runId, ALLOWED_USER), responder);

    expect(responder.ephemerals).toHaveLength(1);
    expect(responder.ephemerals[0]).toContain(NOT_AWAITING_MESSAGE);
    expect((await runStatus(pool, runId)).status).toBe("superseded");
  });

  it("A3·A4 승인 → 버튼이 '승인됨 by 사용자'로 바뀜, 두 번째 누름은 무효 응답", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "awaiting_approval");
    const first = new RecordingResponder();
    const second = new RecordingResponder();

    await handleApprovalButton(decide, click(runId, ALLOWED_USER), first);
    await handleApprovalButton(decide, click(runId, ALLOWED_USER), second);

    expect(first.replaced).toHaveLength(1);
    const replaced = first.replaced[0];
    expect(replaced?.blocks.some((block) => block.type === "actions")).toBe(false);
    expect(replaced?.text).toBe(`승인됨 by <@${ALLOWED_USER}>`);
    expect(second.replaced).toHaveLength(0);
    expect(second.ephemerals[0]).toContain(NOT_AWAITING_MESSAGE);
    expect((await runStatus(pool, runId)).status).toBe("approved");
  });

  it("거절 → 버튼이 '거절됨 by 사용자'로 바뀜", async () => {
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "awaiting_approval");
    const responder = new RecordingResponder();

    await handleApprovalButton(decide, click(runId, ALLOWED_USER, "rejected"), responder);

    expect(responder.replaced[0]?.text).toBe(`거절됨 by <@${ALLOWED_USER}>`);
    expect((await runStatus(pool, runId)).status).toBe("rejected");
  });
});
