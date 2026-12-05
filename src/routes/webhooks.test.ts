import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { activeRuns, delayEveryQuery, deliveriesById, forceRunStatus, runsFor } from "../../test/helpers/db.js";
import {
  ALLOWED_LOGIN,
  STRANGER_LOGIN,
  TEST_SECRET,
  loadFixture,
  pullRequestPayload,
  sendWebhook,
  sha,
  sign,
  uniqueRepo,
  type PullRequestOptions,
  type SendOptions,
} from "../../test/helpers/github.js";
import { startServer, type TestServer } from "../../test/helpers/http.js";
import { createApp } from "../app.js";
import { FakeRunQueue, jobIdForRun } from "../queue.js";
import type { ReceiveWebhookResult } from "../services/webhook-service.js";

// spec 1절 W1~W11. 라우트 → 서비스 → 테스트 DB까지 실제 HTTP로 확인한다.
// 테스트마다 다른 저장소 이름과 전달 ID를 써서 서로(그리고 다른 테스트 파일과) 겹치지 않는다.

const A = sha("a");
const B = sha("b");
const C = sha("c");
const CONCURRENCY_ROUNDS = 20;

interface Harness {
  pool: pg.Pool;
  queue: FakeRunQueue;
  logs: { message: string; error: unknown }[];
  server: TestServer;
}

async function startHarness(pool: pg.Pool, bodyLimit = "1mb"): Promise<Harness> {
  const queue = new FakeRunQueue();
  const logs: Harness["logs"] = [];
  const app = createApp({
    config: {
      webhookSecret: TEST_SECRET,
      webhookBodyLimit: bodyLimit,
      allowedGithubLogins: new Set([ALLOWED_LOGIN]),
    },
    pool,
    queue,
    log: (message, error) => logs.push({ message, error }),
  });
  return { pool, queue, logs, server: await startServer(app) };
}

let pool: pg.Pool;
let h: Harness;

beforeAll(() => {
  pool = new pg.Pool({ connectionString: inject("testDatabaseUrl"), max: 10 });
});

afterAll(async () => {
  await pool.end();
});

beforeEach(async () => {
  h = await startHarness(pool);
});

afterEach(async () => {
  await h.server.close();
});

function send(target: Harness, options: PullRequestOptions, sendOptions: SendOptions = {}): Promise<Response> {
  return sendWebhook(target.server.url, pullRequestPayload(options), sendOptions);
}

async function expectAccepted(res: Response): Promise<ReceiveWebhookResult> {
  expect(res.status).toBe(202);
  return (await res.json()) as ReceiveWebhookResult;
}

describe("W1 서명 검증", () => {
  it("다른 비밀 값으로 서명 → 401, 아무것도 저장하지 않음", async () => {
    const repo = uniqueRepo();
    const deliveryId = randomUUID();
    const raw = JSON.stringify(pullRequestPayload({ repo, headSha: A }));
    const res = await sendWebhook(h.server.url, raw, { deliveryId, signature: sign(raw, "wrong-secret") });

    expect(res.status).toBe(401);
    expect(await deliveriesById(pool, deliveryId)).toHaveLength(0);
    expect(await runsFor(pool, repo)).toHaveLength(0);
    expect(h.queue.jobIds).toHaveLength(0);
  });

  it("서명 헤더 없음 → 401", async () => {
    const res = await send(h, { repo: uniqueRepo(), headSha: A }, { signature: null });
    expect(res.status).toBe(401);
  });

  it("서명한 뒤 본문 변조 → 401", async () => {
    const original = JSON.stringify(pullRequestPayload({ repo: uniqueRepo(), headSha: A }));
    const tampered = original.replace(A, B);
    const res = await sendWebhook(h.server.url, tampered, { signature: sign(original) });
    expect(res.status).toBe(401);
  });

  it("길이가 다른 서명·sha1 형식 → 401", async () => {
    const body = { repo: uniqueRepo(), headSha: A };
    expect((await send(h, body, { signature: "sha256=abcd" })).status).toBe(401);
    expect((await send(h, body, { signature: `sha1=${"0".repeat(40)}` })).status).toBe(401);
  });

  it("파싱된 JSON이 아니라 원본 바이트로 검증: 공백이 다른 같은 JSON도 원본 서명이면 통과", async () => {
    const raw = JSON.stringify(pullRequestPayload({ repo: uniqueRepo(), headSha: A }), null, 2);
    const res = await sendWebhook(h.server.url, raw, { event: "ping", signature: sign(raw) });
    expect(res.status).not.toBe(401);
  });
});

describe("요청 검증 (서명 통과 후)", () => {
  it("깨진 JSON → 400", async () => {
    const res = await sendWebhook(h.server.url, "{not json", {});
    expect(res.status).toBe(400);
  });

  it("X-GitHub-Delivery 없음 → 400", async () => {
    const raw = JSON.stringify(pullRequestPayload({ repo: uniqueRepo(), headSha: A }));
    const res = await fetch(`${h.server.url}/webhooks/github`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-GitHub-Event": "pull_request", "X-Hub-Signature-256": sign(raw) },
      body: raw,
    });
    expect(res.status).toBe(400);
  });

  it("대상 이벤트인데 pull_request.head가 없음 → 400", async () => {
    const payload = pullRequestPayload({ repo: uniqueRepo(), headSha: A }) as unknown as {
      pull_request: Record<string, unknown>;
    };
    delete payload.pull_request.head;
    const res = await sendWebhook(h.server.url, payload);
    expect(res.status).toBe(400);
  });

  it("크기 상한 초과 → 413", async () => {
    const small = await startHarness(pool, "1kb");
    try {
      const raw = JSON.stringify({ padding: "x".repeat(2048) });
      const res = await sendWebhook(small.server.url, raw);
      expect(res.status).toBe(413);
    } finally {
      await small.server.close();
    }
  });
});

describe("대상이 아닌 이벤트", () => {
  it("ping 이벤트 → 202, ignored_event 기록만", async () => {
    const deliveryId = randomUUID();
    const res = await sendWebhook(h.server.url, loadFixture("ping.json"), { event: "ping", deliveryId });

    const body = await expectAccepted(res);
    expect(body).toMatchObject({ outcome: "ignored_event", runId: null });
    expect(await deliveriesById(pool, deliveryId)).toMatchObject([{ event: "ping", outcome: "ignored_event" }]);
    expect(h.queue.jobIds).toHaveLength(0);
  });

  it("pull_request closed → ignored_event, 작업 없음", async () => {
    const repo = uniqueRepo();
    const deliveryId = randomUUID();
    const res = await send(h, { repo, headSha: A, action: "closed" }, { deliveryId });

    expect((await expectAccepted(res)).outcome).toBe("ignored_event");
    expect(await deliveriesById(pool, deliveryId)).toMatchObject([{ action: "closed", outcome: "ignored_event" }]);
    expect(await runsFor(pool, repo)).toHaveLength(0);
  });
});

describe("W2 같은 전달 ID 두 번", () => {
  it("작업 1개, 두 번 모두 2xx, 큐 등록 1번", async () => {
    const repo = uniqueRepo();
    const deliveryId = randomUUID();

    const first = await expectAccepted(await send(h, { repo, headSha: A }, { deliveryId }));
    const second = await expectAccepted(await send(h, { repo, headSha: A }, { deliveryId }));

    expect(first).toMatchObject({ outcome: "accepted", duplicate: false, enqueued: true });
    expect(second).toMatchObject({ duplicate: true, runId: null });
    const runs = await runsFor(pool, repo);
    expect(runs).toMatchObject([{ headSha: A, status: "queued" }]);
    expect(first.runId).toBe(runs[0]?.id);
    expect(await deliveriesById(pool, deliveryId)).toHaveLength(1);
    expect(h.queue.jobIds).toEqual([jobIdForRun(runs[0]?.id ?? "")]);
  });
});

describe("W4 reopened이고 같은 SHA", () => {
  it("새 작업 없음, 기존 작업은 그대로", async () => {
    const repo = uniqueRepo();
    await expectAccepted(await send(h, { repo, headSha: A }));
    const reopened = await expectAccepted(await send(h, { repo, headSha: A, action: "reopened" }));

    expect(reopened).toMatchObject({ outcome: "accepted", duplicate: false, runId: null });
    expect(await runsFor(pool, repo)).toMatchObject([{ headSha: A, status: "queued" }]);
    expect(h.queue.jobIds).toHaveLength(1);
  });
});

describe("W5 새 SHA", () => {
  it("이전 작업은 밀려남, 새 작업은 대기", async () => {
    const repo = uniqueRepo();
    await expectAccepted(await send(h, { repo, headSha: A }));
    await expectAccepted(await send(h, { repo, headSha: B, action: "synchronize" }));

    expect(await runsFor(pool, repo)).toMatchObject([
      { headSha: A, status: "superseded" },
      { headSha: B, status: "queued" },
    ]);
  });

  it("다른 PR의 작업은 건드리지 않음", async () => {
    const repo = uniqueRepo();
    await expectAccepted(await send(h, { repo, prNumber: 1, headSha: A }));
    await expectAccepted(await send(h, { repo, prNumber: 2, headSha: B }));

    expect(await runsFor(pool, repo)).toMatchObject([
      { prNumber: 1, status: "queued" },
      { prNumber: 2, status: "queued" },
    ]);
  });
});

describe("W6 fork·비허용 계정", () => {
  const cases: [string, Omit<PullRequestOptions, "repo" | "headSha">][] = [
    ["fork PR (head 저장소가 다름)", { headRepo: "stranger/sample" }],
    ["fork 저장소가 지워짐 (head.repo = null)", { headRepo: null }],
    ["sender·작성자 모두 비허용", { sender: STRANGER_LOGIN, author: STRANGER_LOGIN }],
  ];

  it.each(cases)("%s → 202, blocked_filter 기록만", async (_name, options) => {
    const repo = uniqueRepo();
    const deliveryId = randomUUID();
    const res = await send(h, { repo, headSha: A, ...options }, { deliveryId });

    expect(await expectAccepted(res)).toMatchObject({ outcome: "blocked_filter", runId: null });
    expect(await deliveriesById(pool, deliveryId)).toMatchObject([{ repo, outcome: "blocked_filter" }]);
    expect(await runsFor(pool, repo)).toHaveLength(0);
    expect(h.queue.jobIds).toHaveLength(0);
  });

  it("허용 계정 비교는 대소문자를 구분하지 않음", async () => {
    const repo = uniqueRepo();
    const res = await send(h, { repo, headSha: A, sender: "ME", author: "Me" });
    expect((await expectAccepted(res)).outcome).toBe("accepted");
  });
});

describe("W7 큐 등록 실패", () => {
  it("2xx, 작업은 대기로 남고 로그를 남김", async () => {
    const repo = uniqueRepo();
    h.queue.failWith();

    const body = await expectAccepted(await send(h, { repo, headSha: A }));

    expect(body).toMatchObject({ outcome: "accepted", enqueued: false });
    expect(body.runId).not.toBeNull();
    expect(await runsFor(pool, repo)).toMatchObject([{ id: body.runId, status: "queued" }]);
    expect(h.logs).toHaveLength(1);
  });
});

describe("W8 A → B → A (force-push로 되돌림)", () => {
  it("B는 밀려남, A는 새 작업", async () => {
    const repo = uniqueRepo();
    await expectAccepted(await send(h, { repo, headSha: A }));
    await expectAccepted(await send(h, { repo, headSha: B, action: "synchronize" }));
    const third = await expectAccepted(await send(h, { repo, headSha: A, action: "synchronize" }));

    const runs = await runsFor(pool, repo);
    expect(runs).toMatchObject([
      { headSha: A, status: "superseded" },
      { headSha: B, status: "superseded" },
      { headSha: A, status: "queued" },
    ]);
    expect(third.runId).toBe(runs[2]?.id);
  });
});

describe("W9 A 승인 뒤 B → A", () => {
  it("B는 밀려남, A는 새 작업 없음 (승인된 작업 유지)", async () => {
    const repo = uniqueRepo();
    const first = await expectAccepted(await send(h, { repo, headSha: A }));
    await forceRunStatus(pool, first.runId ?? "", "approved");

    await expectAccepted(await send(h, { repo, headSha: B, action: "synchronize" }));
    const third = await expectAccepted(await send(h, { repo, headSha: A, action: "synchronize" }));

    expect(third.runId).toBeNull();
    expect(await runsFor(pool, repo)).toMatchObject([
      { headSha: A, status: "approved" },
      { headSha: B, status: "superseded" },
    ]);
  });
});

describe("W11 한쪽만 허용 계정", () => {
  it.each([
    ["sender만 허용", { sender: ALLOWED_LOGIN, author: STRANGER_LOGIN }],
    ["PR 작성자만 허용", { sender: STRANGER_LOGIN, author: ALLOWED_LOGIN }],
  ])("%s → 작업 없음", async (_name, accounts) => {
    const repo = uniqueRepo();
    const deliveryId = randomUUID();
    const res = await send(h, { repo, headSha: A, ...accounts }, { deliveryId });

    expect((await expectAccepted(res)).outcome).toBe("blocked_filter");
    expect(await deliveriesById(pool, deliveryId)).toMatchObject([{ outcome: "blocked_filter" }]);
    expect(await runsFor(pool, repo)).toHaveLength(0);
  });
});

// 동시성: 쿼리마다 지연을 넣은 별도 풀로 두 트랜잭션이 겹칠 틈을 넓히고, 여러 번 반복한다.
describe("동시 요청", () => {
  let slowPool: pg.Pool;
  let slow: Harness;

  beforeAll(() => {
    slowPool = new pg.Pool({ connectionString: inject("testDatabaseUrl"), max: 10 });
    delayEveryQuery(slowPool, 5);
  });

  afterAll(async () => {
    await slowPool.end();
  });

  beforeEach(async () => {
    slow = await startHarness(slowPool);
  });

  afterEach(async () => {
    await slow.server.close();
  });

  it(`W3 같은 전달 ID 동시 2건 → 작업 1개 (${String(CONCURRENCY_ROUNDS)}회 반복)`, async () => {
    for (let round = 0; round < CONCURRENCY_ROUNDS; round++) {
      const repo = uniqueRepo();
      const deliveryId = randomUUID();
      const enqueuedBefore = slow.queue.jobIds.length;

      const responses = await Promise.all([
        send(slow, { repo, headSha: A }, { deliveryId }),
        send(slow, { repo, headSha: A }, { deliveryId }),
      ]);
      const bodies = await Promise.all(responses.map(expectAccepted));

      expect(bodies.filter((body) => body.duplicate)).toHaveLength(1);
      const runs = await runsFor(slowPool, repo);
      expect(runs).toHaveLength(1);
      expect(await deliveriesById(slowPool, deliveryId)).toHaveLength(1);
      expect(slow.queue.jobIds.slice(enqueuedBefore)).toEqual([jobIdForRun(runs[0]?.id ?? "")]);
    }
  });

  it(`W10 같은 PR에 다른 SHA 동시 2건 → 끝나지 않은 작업 1개 (${String(CONCURRENCY_ROUNDS)}회 반복)`, async () => {
    for (let round = 0; round < CONCURRENCY_ROUNDS; round++) {
      const repo = uniqueRepo();
      // 이미 진행 중인 작업 C가 있는 상태에서 B와 A가 동시에 도착
      await expectAccepted(await send(slow, { repo, headSha: C }));

      const responses = await Promise.all([
        send(slow, { repo, headSha: A, action: "synchronize" }),
        send(slow, { repo, headSha: B, action: "synchronize" }),
      ]);
      await Promise.all(responses.map(expectAccepted));

      const runs = await runsFor(slowPool, repo);
      const active = activeRuns(runs);
      expect(active).toHaveLength(1);
      expect([A, B]).toContain(active[0]?.headSha);
      expect(runs.filter((run) => run.status === "superseded")).toHaveLength(runs.length - 1);
    }
  });
});
