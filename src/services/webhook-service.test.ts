import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { runsFor } from "../../test/helpers/db.js";
import { ALLOWED_LOGIN, TEST_SECRET, pullRequestPayload, sendWebhook, sha, uniqueRepo } from "../../test/helpers/github.js";
import { startServer, type TestServer } from "../../test/helpers/http.js";
import { createApp } from "../app.js";
import type { RunQueue } from "../queue.js";
import { EnqueueTimeoutError, type ReceiveWebhookResult } from "./webhook-service.js";

// spec 1절 6: 큐 등록이 응답하지 않아도(Redis 멈춤 등) 웹훅은 상한 안에 2xx로 답하고, 작업은 대기로 남는다.

/** 테스트용 상한: 짧게 두어 테스트를 빨리 끝낸다 */
const ENQUEUE_TIMEOUT_MS = 200;
/** 응답이 이 안에 와야 한다: 상한 + DB 트랜잭션 여유. GitHub 제한(10초)보다 훨씬 짧다 */
const RESPONSE_LIMIT_MS = ENQUEUE_TIMEOUT_MS + 1_500;

/** enqueue가 끝나지 않는 큐 (응답하지 않는 Redis 흉내) */
class HangingRunQueue implements RunQueue {
  readonly calls: string[] = [];
  enqueue(runId: string): Promise<void> {
    this.calls.push(runId);
    return new Promise(() => undefined);
  }
}

let pool: pg.Pool;
let server: TestServer;
const queue = new HangingRunQueue();
const logs: { message: string; error: unknown }[] = [];

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: inject("testDatabaseUrl") });
  const app = createApp({
    config: {
      webhookSecret: TEST_SECRET,
      webhookBodyLimit: "1mb",
      allowedGithubLogins: new Set([ALLOWED_LOGIN]),
      enqueueTimeoutMs: ENQUEUE_TIMEOUT_MS,
    },
    pool,
    queue,
    log: (message, error) => logs.push({ message, error }),
  });
  server = await startServer(app);
});

afterAll(async () => {
  await server.close();
  await pool.end();
});

describe("큐 등록 시간 상한", () => {
  it("큐 등록이 응답하지 않으면 상한 뒤 202(enqueued: false) + 로그, DB에는 대기 작업이 남음", async () => {
    const repo = uniqueRepo();

    const sentAt = performance.now();
    const res = await sendWebhook(server.url, pullRequestPayload({ repo, headSha: sha("a") }), {
      deliveryId: randomUUID(),
    });
    const elapsed = performance.now() - sentAt;

    expect(res.status).toBe(202);
    expect(elapsed).toBeLessThan(RESPONSE_LIMIT_MS);
    expect(elapsed).toBeGreaterThanOrEqual(ENQUEUE_TIMEOUT_MS - 10);
    const body = (await res.json()) as ReceiveWebhookResult;
    expect(body).toMatchObject({ outcome: "accepted", duplicate: false, enqueued: false });

    const runs = await runsFor(pool, repo);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ headSha: sha("a"), status: "queued" });
    expect(queue.calls).toEqual([runs[0]?.id]);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.error).toBeInstanceOf(EnqueueTimeoutError);
  });
});
