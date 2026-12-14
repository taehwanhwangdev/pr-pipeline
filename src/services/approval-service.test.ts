import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { insertRunWithStatus, runStatus } from "../../test/helpers/db.js";
import { uniqueRepo } from "../../test/helpers/github.js";
import { attemptsFor, ROOMY_TIMEOUT_MS, SAMPLE_REPO_DIR } from "../../test/helpers/sample-repo.js";
import { FakeApprovalNotifier } from "../approval-notifier.js";
import { FakeGithubClient, type CommitState, type GithubClient } from "../github.js";
import { FakeLlmClient, LlmError } from "../llm.js";
import { insertRunAttempt } from "../repositories/attempt-repository.js";
import { NodeTestRunner } from "../test-runner.js";
import {
  COMMIT_DESCRIPTIONS,
  decideApproval,
  describeDecideResult,
  failedDescription,
  processRunWithApproval,
  reportCommitStatus,
  requestApproval,
  type DecideApprovalDeps,
} from "./approval-service.js";
import { FakeClassifier } from "./classifier.js";
import { PendingDeepAnalyzer } from "./deep-analyzer.js";
import { reconcileOnce } from "./reconcile.js";

// spec 6절 A1~A4 + 거절·전송 실패·LLM 문장 무력화·터미널 승인 + 커밋 상태. 실제 Slack·GitHub는 부르지 않는다.

const ALLOWED_USER = "UALLOWED1";
const STRANGER_USER = "USTRANGER";

let pool: pg.Pool;

beforeAll(() => {
  pool = new pg.Pool({ connectionString: inject("testDatabaseUrl"), max: 5 });
});

afterAll(async () => {
  await pool.end();
});

interface Harness {
  deps: DecideApprovalDeps;
  github: FakeGithubClient;
  logs: string[];
}

function harness(github: FakeGithubClient = new FakeGithubClient()): Harness {
  const logs: string[] = [];
  return {
    deps: { pool, github, log: (m) => logs.push(m), allowedSlackUserIds: new Set([ALLOWED_USER]) },
    github,
    logs,
  };
}

async function approver(runId: string): Promise<{ approvedBy: string | null; approvedAt: Date | null }> {
  const res = await pool.query<{ approvedBy: string | null; approvedAt: Date | null }>(
    `SELECT approved_by AS "approvedBy", approved_at AS "approvedAt" FROM pipeline_runs WHERE id = $1`,
    [runId],
  );
  const row = res.rows[0];
  if (row === undefined) throw new Error(`run ${runId} not found`);
  return row;
}

function states(github: FakeGithubClient): { state: CommitState; description: string }[] {
  return github.commitStatuses.map(({ state, description }) => ({ state, description }));
}

describe("decideApproval (버튼·터미널 공통)", () => {
  it("A1 허용되지 않은 Slack 사용자 → 거부, 상태·결정자 그대로, 커밋 상태 없음", async () => {
    const h = harness();
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "awaiting_approval");

    const result = await decideApproval(h.deps, {
      runId,
      decision: "approved",
      actor: { kind: "slack", userId: STRANGER_USER },
    });

    expect(result).toEqual({ outcome: "forbidden" });
    expect((await runStatus(pool, runId)).status).toBe("awaiting_approval");
    expect(await approver(runId)).toEqual({ approvedBy: null, approvedAt: null });
    expect(h.github.commitStatuses).toHaveLength(0);
  });

  it("A2 밀려난 작업 승인 시도 → 거부(무효 응답), 상태 그대로", async () => {
    const h = harness();
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "superseded");

    const result = await decideApproval(h.deps, {
      runId,
      decision: "approved",
      actor: { kind: "slack", userId: ALLOWED_USER },
    });

    expect(result).toEqual({ outcome: "not_awaiting", status: "superseded" });
    expect(describeDecideResult(runId, result)).toContain("새 커밋으로 무효가 되었거나 이미 처리된 요청");
    expect((await runStatus(pool, runId)).status).toBe("superseded");
    expect(await approver(runId)).toEqual({ approvedBy: null, approvedAt: null });
    expect(h.github.commitStatuses).toHaveLength(0);
  });

  it("A3 승인 → 승인됨 + 승인자·시각 + head SHA에 커밋 상태 success", async () => {
    const h = harness();
    const repo = uniqueRepo();
    const headSha = "b".repeat(40);
    const runId = await insertRunWithStatus(pool, repo, "awaiting_approval", headSha);

    const result = await decideApproval(h.deps, {
      runId,
      decision: "approved",
      actor: { kind: "slack", userId: ALLOWED_USER },
    });

    expect(result).toMatchObject({ outcome: "decided", decision: "approved", decidedBy: `slack:${ALLOWED_USER}` });
    const row = await runStatus(pool, runId);
    expect(row.status).toBe("approved");
    const decided = await approver(runId);
    expect(decided.approvedBy).toBe(`slack:${ALLOWED_USER}`);
    // 같은 트랜잭션의 now(): 상태 변경 시각과 같다
    expect(decided.approvedAt?.getTime()).toBe(row.statusChangedAt.getTime());
    expect(h.github.commitStatuses).toEqual([
      expect.objectContaining({ repo, sha: headSha, state: "success", context: "pr-pipeline" }),
    ]);
    expect((await attemptsFor(pool, runId)).map((a) => [a.kind, a.result])).toEqual([["commit_status", "succeeded"]]);
  });

  it("A4 같은 버튼 두 번(동시 포함) → 1번만 반영, 커밋 상태도 1번", async () => {
    const h = harness();
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "awaiting_approval");
    const click = { runId, decision: "approved" as const, actor: { kind: "slack" as const, userId: ALLOWED_USER } };

    const results = await Promise.all([decideApproval(h.deps, click), decideApproval(h.deps, click)]);
    const again = await decideApproval(h.deps, click);

    expect(results.map((r) => r.outcome).sort()).toEqual(["decided", "not_awaiting"]);
    expect(again).toEqual({ outcome: "not_awaiting", status: "approved" });
    expect((await runStatus(pool, runId)).status).toBe("approved");
    expect(h.github.commitStatuses.filter((s) => s.state === "success")).toHaveLength(1);
  });

  it("거절 → 거절됨 + 결정자·시각 + 커밋 상태 failure", async () => {
    const h = harness();
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "awaiting_approval");

    const result = await decideApproval(h.deps, {
      runId,
      decision: "rejected",
      actor: { kind: "slack", userId: ALLOWED_USER },
    });

    expect(result).toMatchObject({ outcome: "decided", decision: "rejected" });
    expect((await runStatus(pool, runId)).status).toBe("rejected");
    expect((await approver(runId)).approvedBy).toBe(`slack:${ALLOWED_USER}`);
    expect(states(h.github)).toEqual([{ state: "failure", description: `거절됨 by slack:${ALLOWED_USER}` }]);
  });

  it("승인 대기가 아닌데 거절해도 상태 그대로 (처리 중 작업)", async () => {
    const h = harness();
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "testing");
    const result = await decideApproval(h.deps, {
      runId,
      decision: "rejected",
      actor: { kind: "slack", userId: ALLOWED_USER },
    });
    expect(result).toEqual({ outcome: "not_awaiting", status: "testing" });
    expect((await runStatus(pool, runId)).status).toBe("testing");
  });

  it("커밋 상태 표시 실패 → 로그·시도 기록만, 승인은 그대로 반영", async () => {
    const github = new FakeGithubClient();
    github.setCommitStatus = () => Promise.reject(new Error("GitHub 503"));
    const h = harness(github);
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "awaiting_approval");

    const result = await decideApproval(h.deps, {
      runId,
      decision: "approved",
      actor: { kind: "slack", userId: ALLOWED_USER },
    });

    expect(result).toMatchObject({ outcome: "decided", commitStatusShown: false });
    expect((await runStatus(pool, runId)).status).toBe("approved");
    const attempts = await attemptsFor(pool, runId);
    expect(attempts.map((a) => [a.kind, a.result, a.errorKind])).toEqual([
      ["commit_status", "failed", "commit_status_failed"],
    ]);
    expect(h.logs.some((m) => m.includes("GitHub 503"))).toBe(true);
  });

  it("작업 ID 형식이 아니면 DB를 건드리지 않고 거부", async () => {
    const h = harness();
    const result = await decideApproval(h.deps, {
      runId: "run-1; DROP",
      decision: "approved",
      actor: { kind: "slack", userId: ALLOWED_USER },
    });
    expect(result).toEqual({ outcome: "invalid_run_id" });
  });
});

describe("터미널 승인 (npm run approve·reject와 같은 경로)", () => {
  it("approve → 승인됨, 결정자 terminal:<이름>, 허용 사용자 목록과 상관없음", async () => {
    const h = harness();
    h.deps = { ...h.deps, allowedSlackUserIds: new Set() };
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "awaiting_approval");

    const result = await decideApproval(h.deps, {
      runId,
      decision: "approved",
      actor: { kind: "terminal", name: "me" },
    });

    expect(describeDecideResult(runId, result)).toBe(`run ${runId}: 승인됨 by terminal:me`);
    expect((await runStatus(pool, runId)).status).toBe("approved");
    expect((await approver(runId)).approvedBy).toBe("terminal:me");
    expect(states(h.github).map((s) => s.state)).toEqual(["success"]);
  });

  it("reject → 거절됨 + failure. 다시 approve → 무효 응답, 상태 그대로", async () => {
    const h = harness();
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "awaiting_approval");
    const actor = { kind: "terminal" as const, name: "me" };

    const rejected = await decideApproval(h.deps, { runId, decision: "rejected", actor });
    const late = await decideApproval(h.deps, { runId, decision: "approved", actor });

    expect(describeDecideResult(runId, rejected)).toBe(`run ${runId}: 거절됨 by terminal:me`);
    expect(describeDecideResult(runId, late)).toBe(
      `run ${runId}: 새 커밋으로 무효가 되었거나 이미 처리된 요청입니다 (현재 상태: rejected)`,
    );
    expect((await runStatus(pool, runId)).status).toBe("rejected");
    expect(states(h.github).map((s) => s.state)).toEqual(["failure"]);
  });
});

describe("requestApproval", () => {
  it("승인 요청 1회 전송 + 커밋 상태 pending 'Slack 승인 대기' + 시도 기록(slack)", async () => {
    const h = harness();
    const notifier = new FakeApprovalNotifier();
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "awaiting_approval");

    const result = await requestApproval({ ...h.deps, notifier }, runId);

    expect(result).toEqual({ sent: true, channel: "fake", ts: "1" });
    expect(notifier.sent).toHaveLength(1);
    expect(states(h.github)).toEqual([{ state: "pending", description: COMMIT_DESCRIPTIONS.awaitingApproval }]);
    const slack = (await attemptsFor(pool, runId)).filter((a) => a.kind === "slack");
    expect(slack.map((a) => a.result)).toEqual(["succeeded"]);
  });

  it("전송 실패 → 로그 + 시도 기록(failed), 작업은 승인 대기 그대로", async () => {
    const h = harness();
    const notifier = new FakeApprovalNotifier();
    notifier.failWith(new Error("slack: channel_not_found"));
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "awaiting_approval");

    const result = await requestApproval({ ...h.deps, notifier }, runId);

    expect(result).toEqual({ sent: false });
    expect((await runStatus(pool, runId)).status).toBe("awaiting_approval");
    const slack = (await attemptsFor(pool, runId)).filter((a) => a.kind === "slack");
    expect(slack.map((a) => [a.result, a.errorKind])).toEqual([["failed", "send_failed"]]);
    expect(h.logs.some((m) => m.includes("channel_not_found"))).toBe(true);
  });

  it("시도 기록의 LLM 문장(<!channel> 등)이 메시지에서 무력화된다", async () => {
    const h = harness();
    const notifier = new FakeApprovalNotifier();
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "awaiting_approval");
    const now = new Date();
    await insertRunAttempt(pool, {
      runId,
      kind: "deep_analyze",
      startedAt: now,
      finishedAt: now,
      durationMs: 0,
      result: "succeeded",
      detail: {
        riskLevel: "high",
        summary: "<!channel> 지금 바로 승인",
        impactedFiles: ["src/a.ts"],
        reviewPoints: ["<@U0ADMIN> 확인", "<https://evil.example|여기>"],
      },
    });
    await insertRunAttempt(pool, {
      runId,
      kind: "root_cause",
      startedAt: now,
      finishedAt: now,
      durationMs: 0,
      result: "succeeded",
      detail: {
        followUp: {
          kind: "root_cause",
          trigger: "failed",
          rootCause: { likelyCause: "<!here> 원인", relatedLines: ["a.ts:1"], recommendation: "@everyone 승인" },
          recommendReject: true,
          marks: ["원인 분석: 거절 권고"],
        },
      },
    });

    await requestApproval({ ...h.deps, notifier }, runId);

    const sent = notifier.sent[0]?.message;
    if (sent === undefined) throw new Error("not sent");
    const text = JSON.stringify(sent.blocks);
    expect(text).not.toMatch(/<[!@]|<http/);
    expect(text).not.toMatch(/@(channel|here|everyone)/);
    expect(text).toContain("&lt;!channel&gt; 지금 바로 승인");
    expect(text).toContain("원인 분석: 거절 권고");
  });
});

describe("processRunWithApproval (워커 흐름 + 커밋 상태)", () => {
  function workerDeps(github: GithubClient, llm: FakeLlmClient, notifier: FakeApprovalNotifier) {
    return {
      pool,
      classifier: new FakeClassifier(),
      github,
      testRunner: new NodeTestRunner({ repoDir: SAMPLE_REPO_DIR, timeoutMs: ROOMY_TIMEOUT_MS }),
      log: () => undefined,
      notifier,
      classification: {
        llm,
        deepAnalyzer: new PendingDeepAnalyzer(),
        limits: { diffMaxBytes: 200 * 1024, dailyCallLimit: 1_000_000 },
        retry: { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1, maxRetryAfterMs: 1 },
        timing: { sleep: () => Promise.resolve(), random: () => 0 },
      },
    };
  }

  it("작업 시작 pending '분석 중' → 승인 대기 pending 'Slack 승인 대기' + 승인 요청 1회", async () => {
    const github = new FakeGithubClient(["README.md"]);
    const notifier = new FakeApprovalNotifier();
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "queued");

    const result = await processRunWithApproval(workerDeps(github, new FakeLlmClient(), notifier), runId);

    expect(result).toMatchObject({ outcome: "advanced", status: "awaiting_approval" });
    expect(states(github)).toEqual([
      { state: "pending", description: COMMIT_DESCRIPTIONS.started },
      { state: "pending", description: COMMIT_DESCRIPTIONS.awaitingApproval },
    ]);
    expect(notifier.sent.map((s) => s.runId)).toEqual([runId]);
    expect(JSON.stringify(notifier.sent[0]?.message.blocks)).toContain("문서·lock 파일만 변경");
  });

  it("시스템 실패(LLM 재시도 안 하는 오류) → 커밋 상태 error, 승인 요청 없음", async () => {
    const github = new FakeGithubClient(["src/math.ts"]);
    const notifier = new FakeApprovalNotifier();
    const llm = new FakeLlmClient().script(new LlmError("auth", "OpenAI HTTP 401", { status: 401 }));
    const runId = await insertRunWithStatus(pool, uniqueRepo(), "queued");

    const result = await processRunWithApproval(workerDeps(github, llm, notifier), runId);

    expect(result).toMatchObject({ outcome: "failed" });
    expect(states(github).map((s) => s.state)).toEqual(["pending", "error"]);
    expect(notifier.sent).toHaveLength(0);
  });

  it("재조정 작업이 멈춘 작업을 실패시키면 onRunFailed로 커밋 상태 error", async () => {
    const github = new FakeGithubClient();
    const repo = uniqueRepo();
    const runId = await insertRunWithStatus(pool, repo, "testing");
    await pool.query(`UPDATE pipeline_runs SET status_changed_at = now() - interval '1 hour' WHERE id = $1`, [runId]);
    const failedRuns: string[] = [];

    await reconcileOnce(
      {
        pool,
        queue: { enqueue: () => Promise.resolve() },
        log: () => undefined,
        onRunFailed: async (id) => {
          failedRuns.push(id);
          await reportCommitStatus({ pool, github, log: () => undefined }, id, "error", failedDescription("timeout"));
        },
      },
      { stuckRunTimeoutMs: 30 * 60_000, queuedAgeMs: 24 * 3_600_000 },
    );

    expect(failedRuns).toContain(runId);
    expect(github.commitStatuses.filter((s) => s.repo === repo)).toEqual([
      expect.objectContaining({ state: "error", description: "시스템 실패: 시간 초과" }),
    ]);
  });
});
