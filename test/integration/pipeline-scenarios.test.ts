import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterEach, describe, expect, inject, it } from "vitest";
import { FakeLlmClient, LlmError } from "../../src/llm.js";
import { COMMIT_DESCRIPTIONS, decideApproval } from "../../src/services/approval-service.js";
import { requeueRun } from "../../src/services/requeue.js";
import { FOLLOW_UP_MARKS } from "../../src/services/test-follow-up.js";
import { runsFor } from "../helpers/db.js";
import { pullRequestPayload, sendWebhook, sha, uniqueRepo } from "../helpers/github.js";
import { GatedLlmClient, startPipeline, TEST_RETRY, type Pipeline } from "../helpers/pipeline.js";

// spec 9절 E2~E5: 웹훅 → 큐(BullMQ) → 워커(main.ts와 같은 조립) → 승인 대기 → (거절·requeue).
// 가짜 GitHub·LLM·Slack, 실제 테스트 DB·Redis·샘플 저장소 테스트 실행. 기다리기는 워커의 처리 완료 약속으로 한다.
// E1 축약판은 webhook-to-approval.test.ts.

/** 한 시나리오의 상한: 샘플 저장소 테스트 실행(실패 + 재실행 포함) 몇 번보다 넉넉하게 */
const SCENARIO_TIMEOUT_MS = 30_000;

let pipeline: Pipeline | null = null;

afterEach(async () => {
  await pipeline?.close();
  pipeline = null;
});

async function start(options: Parameters<typeof startPipeline>[1]): Promise<Pipeline> {
  pipeline = await startPipeline(inject("testDatabaseUrl"), options);
  return pipeline;
}

interface RunDetailRow {
  status: string;
  reanalysisCount: number;
  failureReason: string | null;
  approvedBy: string | null;
}

async function runDetail(pool: pg.Pool, runId: string): Promise<RunDetailRow | undefined> {
  const res = await pool.query<RunDetailRow>(
    `SELECT status, reanalysis_count AS "reanalysisCount", failure_reason AS "failureReason",
            approved_by AS "approvedBy"
       FROM pipeline_runs WHERE id = $1`,
    [runId],
  );
  return res.rows[0];
}

interface AttemptSummary {
  kind: string;
  result: string;
  errorKind: string | null;
}

async function attemptKinds(pool: pg.Pool, runId: string): Promise<AttemptSummary[]> {
  const res = await pool.query<AttemptSummary>(
    `SELECT kind, result, error_kind AS "errorKind" FROM run_attempts WHERE run_id = $1 ORDER BY id`,
    [runId],
  );
  return res.rows;
}

/** 서명한 웹훅 1건 → 202 → 이 PR·SHA의 작업 ID */
async function sendPullRequest(
  p: Pipeline,
  repo: string,
  headSha: string,
  action: "opened" | "synchronize" = "opened",
): Promise<string> {
  const res = await sendWebhook(p.server.url, pullRequestPayload({ repo, headSha, action }), {
    deliveryId: randomUUID(),
  });
  expect(res.status).toBe(202);
  const run = (await runsFor(p.pool, repo)).find((r) => r.headSha === headSha && r.status !== "superseded");
  if (run === undefined) throw new Error(`작업이 만들어지지 않음: ${repo} ${headSha}`);
  return run.id;
}

function serverError(): LlmError {
  return new LlmError("server", "fake: 503 overloaded", { status: 503 });
}

describe("E2 문서만 변경", () => {
  it("규칙으로 끝남 → LLM 호출 0회, 테스트 실행 없음 → 승인 대기 + 승인 요청 1건", async () => {
    const light = new FakeLlmClient();
    const p = await start({ lightLlm: light, changedFiles: ["README.md", "docs/guide.md"] });
    const repo = uniqueRepo();

    const runId = await sendPullRequest(p, repo, sha("a"));
    const result = await p.processed(runId);

    expect(result).toMatchObject({ outcome: "advanced", status: "awaiting_approval" });
    expect(await runDetail(p.pool, runId)).toMatchObject({ status: "awaiting_approval", reanalysisCount: 0 });
    expect(p.deepLlm.calls).toHaveLength(0);
    expect(p.rootCauseLlm.calls).toHaveLength(0);
    expect(light.calls).toHaveLength(0);

    const attempts = await attemptKinds(p.pool, runId);
    expect(attempts.filter((a) => ["light_classify", "deep_analyze", "root_cause"].includes(a.kind))).toEqual([]);
    expect(attempts.filter((a) => a.kind === "test_run" || a.kind === "test_rerun")).toEqual([]);
    expect(attempts).toContainEqual({ kind: "rule_classify", result: "docs_only", errorKind: null });

    expect(p.notifier.sent.map((s) => s.runId)).toEqual([runId]);
    expect(p.github.commitStatuses.map((s) => [s.state, s.description])).toEqual([
      ["pending", COMMIT_DESCRIPTIONS.started],
      ["pending", COMMIT_DESCRIPTIONS.awaitingApproval],
    ]);
    expect(p.errors).toEqual([]);
  }, SCENARIO_TIMEOUT_MS);
});

describe("E3 같은 PR에 새 커밋", () => {
  it("처리 중인 옛 작업은 밀려나 다음 단계로 못 가고, 새 작업만 승인 대기까지 진행", async () => {
    const inner = new FakeLlmClient();
    const gated = new GatedLlmClient(inner);
    const p = await start({ lightLlm: gated });
    const repo = uniqueRepo();
    p.github.setHead(repo, 1, sha("a"));

    try {
      const oldRunId = await sendPullRequest(p, repo, sha("a"));
      // 옛 작업이 경량 분류(LLM) 호출 중일 때 새 커밋 웹훅이 온다
      await gated.called;
      p.github.setHead(repo, 1, sha("b"));
      const newRunId = await sendPullRequest(p, repo, sha("b"), "synchronize");

      // 웹훅 트랜잭션이 커밋된 시점에 옛 작업은 이미 밀려나 있다
      expect(await runDetail(p.pool, oldRunId)).toMatchObject({ status: "superseded" });
      gated.release();

      expect(await p.processed(oldRunId)).toMatchObject({ outcome: "abandoned", at: "classifying" });
      expect(await p.processed(newRunId)).toMatchObject({ outcome: "advanced", status: "awaiting_approval" });
    } finally {
      gated.release();
    }

    const runs = await runsFor(p.pool, repo);
    expect(runs.map((r) => [r.headSha, r.status])).toEqual([
      [sha("a"), "superseded"],
      [sha("b"), "awaiting_approval"],
    ]);
    const [oldRun, newRun] = runs;
    // 옛 작업: 분류 LLM 응답은 버려지고 테스트는 실행하지 않음 / 새 작업: 테스트 통과
    const oldAttempts = await attemptKinds(p.pool, oldRun?.id ?? "");
    expect(oldAttempts.filter((a) => a.kind === "test_run")).toEqual([]);
    const newAttempts = await attemptKinds(p.pool, newRun?.id ?? "");
    expect(newAttempts).toContainEqual({ kind: "test_run", result: "passed", errorKind: null });

    // 승인 요청과 "승인 대기" 커밋 상태는 새 작업(새 SHA)에만
    expect(p.notifier.sent.map((s) => s.runId)).toEqual([newRun?.id]);
    expect(
      p.github.commitStatuses
        .filter((s) => s.description === COMMIT_DESCRIPTIONS.awaitingApproval)
        .map((s) => s.sha),
    ).toEqual([sha("b")]);
    expect(inner.calls).toHaveLength(2);
    expect(p.errors).toEqual([]);
  }, SCENARIO_TIMEOUT_MS);
});

describe("E4 테스트 실패 → 원인 분석 → 거절", () => {
  it("실패 → 재실행 실패 → 원인 분석 1회 → 승인 대기(거절 권고) → 거절 → 거절됨 + 커밋 상태 failure", async () => {
    // src/discount.ts → src/discount.test.ts (샘플 저장소에서 일부러 실패하는 테스트)
    const p = await start({ changedFiles: ["src/discount.ts"] });
    const repo = uniqueRepo();

    const runId = await sendPullRequest(p, repo, sha("c"));
    const result = await p.processed(runId);

    expect(result).toMatchObject({
      outcome: "advanced",
      status: "awaiting_approval",
      test: { result: "failed", rerun: { result: "failed" }, followUp: { kind: "root_cause", recommendReject: true } },
    });
    expect(await runDetail(p.pool, runId)).toMatchObject({ status: "awaiting_approval", reanalysisCount: 1 });
    const attempts = await attemptKinds(p.pool, runId);
    expect(attempts.filter((a) => ["test_run", "test_rerun", "root_cause"].includes(a.kind))).toEqual([
      { kind: "test_run", result: "failed", errorKind: null },
      { kind: "test_rerun", result: "failed", errorKind: null },
      { kind: "root_cause", result: "succeeded", errorKind: null },
    ]);
    expect(p.rootCauseLlm.calls).toHaveLength(1);

    // 승인 요청 메시지에 거절 권고가 보인다
    expect(p.notifier.sent).toHaveLength(1);
    expect(JSON.stringify(p.notifier.sent[0]?.message.blocks)).toContain(FOLLOW_UP_MARKS.recommendReject);

    // 터미널 거절 (npm run reject와 같은 경로)
    const decided = await decideApproval(
      { pool: p.pool, github: p.github, log: () => undefined, allowedSlackUserIds: new Set() },
      { runId, decision: "rejected", actor: { kind: "terminal", name: "tester" } },
    );
    expect(decided).toMatchObject({ outcome: "decided", decision: "rejected", commitStatusShown: true });
    expect(await runDetail(p.pool, runId)).toMatchObject({ status: "rejected", approvedBy: "terminal:tester" });
    expect(p.github.commitStatuses.at(-1)).toMatchObject({ sha: sha("c"), state: "failure" });
    expect(p.errors).toEqual([]);
  }, SCENARIO_TIMEOUT_MS);
});

describe("E5 LLM 오류 → 실패 → requeue → 완료", () => {
  it("경량 분류 재시도 소진 → 실패(retry_exhausted) + 커밋 상태 error → requeue → 다시 처리되어 승인 대기", async () => {
    // 첫 호출 + 재시도 2번 = 3번 모두 503. 그다음(requeue 뒤)은 기본 응답(고성능 분석 불필요)
    const light = new FakeLlmClient().script(serverError(), serverError(), serverError());
    const p = await start({ lightLlm: light });
    const repo = uniqueRepo();

    const runId = await sendPullRequest(p, repo, sha("d"));
    expect(await p.processed(runId, 1)).toMatchObject({ outcome: "failed", reason: "retry_exhausted" });
    expect(await runDetail(p.pool, runId)).toMatchObject({ status: "failed", failureReason: "retry_exhausted" });
    expect(p.github.commitStatuses.at(-1)).toMatchObject({ sha: sha("d"), state: "error" });
    expect(p.notifier.sent).toEqual([]);

    // 수동 재처리 (npm run requeue와 같은 경로): 실패 → 대기 + 큐 등록 → 워커가 분류부터 다시
    expect(await requeueRun({ pool: p.pool, queue: p.queue }, runId)).toEqual({ outcome: "requeued" });
    expect(await p.processed(runId, 2)).toMatchObject({ outcome: "advanced", status: "awaiting_approval" });

    expect(await runDetail(p.pool, runId)).toMatchObject({
      status: "awaiting_approval",
      failureReason: null,
      reanalysisCount: 0,
    });
    const lightAttempts = (await attemptKinds(p.pool, runId)).filter((a) => a.kind === "light_classify");
    expect(lightAttempts).toEqual([
      ...Array.from({ length: TEST_RETRY.maxRetries + 1 }, () => ({
        kind: "light_classify",
        result: "failed",
        errorKind: "server",
      })),
      { kind: "light_classify", result: "succeeded", errorKind: null },
    ]);
    expect(light.calls).toHaveLength(TEST_RETRY.maxRetries + 2);
    expect(p.notifier.sent.map((s) => s.runId)).toEqual([runId]);
    expect(p.errors).toEqual([]);
  }, SCENARIO_TIMEOUT_MS);
});
