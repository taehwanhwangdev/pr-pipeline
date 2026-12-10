import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { insertRunWithStatus, runStatus, runsFor } from "../../test/helpers/db.js";
import { sha, uniqueRepo } from "../../test/helpers/github.js";
import { attemptsFor, ROOMY_TIMEOUT_MS, SAMPLE_REPO_DIR } from "../../test/helpers/sample-repo.js";
import { FakeGithubClient } from "../github.js";
import { FakeRunQueue, jobIdForRun } from "../queue.js";
import { NodeTestRunner } from "../test-runner.js";
import { FakeClassifier } from "./classifier.js";
import { processRunThroughTests, type WorkerPipelineDeps } from "./run-pipeline.js";

// 웹훅 도착 순서 역전 대응 (spec 1절 한계, 결정 C) H1~H4. 실제 테스트 DB + 가짜 GitHub·큐.
// insertRunWithStatus는 PR 번호 1로 만든다.

let pool: pg.Pool;

beforeAll(() => {
  pool = new pg.Pool({ connectionString: inject("testDatabaseUrl"), max: 5 });
});

afterAll(async () => {
  await pool.end();
});

function deps(): WorkerPipelineDeps & { github: FakeGithubClient; queue: FakeRunQueue; logs: string[] } {
  const logs: string[] = [];
  return {
    pool,
    classifier: new FakeClassifier(),
    github: new FakeGithubClient(["src/math.ts"]),
    testRunner: new NodeTestRunner({ repoDir: SAMPLE_REPO_DIR, timeoutMs: ROOMY_TIMEOUT_MS }),
    queue: new FakeRunQueue(),
    log: (m) => logs.push(m),
    logs,
  };
}

describe("processRunThroughTests: PR head 확인", () => {
  it("H1 진짜 head가 같으면 정상 진행 (승인 대기까지)", async () => {
    const repo = uniqueRepo();
    const runId = await insertRunWithStatus(pool, repo, "queued", sha("a"));
    const d = deps();
    d.github.setHead(repo, 1, sha("a"));

    await expect(processRunThroughTests(d, runId)).resolves.toMatchObject({
      stage: "test",
      outcome: "advanced",
      status: "awaiting_approval",
    });
    expect(d.github.headCalls).toEqual([{ repo, prNumber: 1 }]);
    expect(d.queue.jobIds).toEqual([]);
    expect(await runsFor(pool, repo)).toHaveLength(1);
  });

  it("H2 다르면 지금 작업 밀려남 + 진짜 head로 새 작업(대기) + 큐 등록, 분류·테스트 안 함", async () => {
    const repo = uniqueRepo();
    const runId = await insertRunWithStatus(pool, repo, "queued", sha("a"));
    const d = deps();
    d.github.setHead(repo, 1, sha("b"));

    const result = await processRunThroughTests(d, runId);

    expect(result).toMatchObject({ outcome: "stale_head", headSha: sha("b"), enqueued: true });
    const newRunId = (result as { newRunId: string | null }).newRunId;
    expect(newRunId).not.toBeNull();
    expect(await runsFor(pool, repo)).toEqual([
      { id: runId, prNumber: 1, headSha: sha("a"), status: "superseded" },
      { id: newRunId, prNumber: 1, headSha: sha("b"), status: "queued" },
    ]);
    expect(d.queue.jobIds).toEqual([jobIdForRun(newRunId ?? "")]);
    expect(d.github.calls).toEqual([]);
    expect(await attemptsFor(pool, runId)).toEqual([]);
  });

  it("H3 진짜 head의 작업이 이미 승인됨이면 새 작업을 만들지 않음 (지금 작업은 밀려남)", async () => {
    const repo = uniqueRepo();
    const approvedId = await insertRunWithStatus(pool, repo, "approved", sha("b"));
    const runId = await insertRunWithStatus(pool, repo, "queued", sha("a"));
    const d = deps();
    d.github.setHead(repo, 1, sha("b"));

    await expect(processRunThroughTests(d, runId)).resolves.toEqual({
      outcome: "stale_head",
      headSha: sha("b"),
      newRunId: null,
      enqueued: false,
    });
    expect(await runsFor(pool, repo)).toEqual([
      { id: approvedId, prNumber: 1, headSha: sha("b"), status: "approved" },
      { id: runId, prNumber: 1, headSha: sha("a"), status: "superseded" },
    ]);
    expect(d.queue.jobIds).toEqual([]);
  });

  it("H4 조회 실패 → 로그만 남기고 그대로 진행", async () => {
    const repo = uniqueRepo();
    const runId = await insertRunWithStatus(pool, repo, "queued", sha("a"));
    const d = deps();
    d.github.failHeadWith(new Error("HTTP 502"));

    await expect(processRunThroughTests(d, runId)).resolves.toMatchObject({
      stage: "test",
      outcome: "advanced",
      status: "awaiting_approval",
    });
    expect(d.logs.some((m) => m.includes("head 조회 실패") && m.includes("HTTP 502"))).toBe(true);
    expect(await runsFor(pool, repo)).toHaveLength(1);
  });

  it("대기가 아닌 작업은 GitHub에 묻지 않는다", async () => {
    const repo = uniqueRepo();
    const runId = await insertRunWithStatus(pool, repo, "testing", sha("a"));
    const d = deps();
    d.github.setHead(repo, 1, sha("b"));

    await expect(processRunThroughTests(d, runId)).resolves.toEqual({ outcome: "skipped" });
    expect(d.github.headCalls).toEqual([]);
    expect((await runStatus(pool, runId)).status).toBe("testing");
  });

  it("큐 등록이 실패해도 새 작업은 대기로 남는다 (재조정 작업이 등록)", async () => {
    const repo = uniqueRepo();
    const runId = await insertRunWithStatus(pool, repo, "queued", sha("a"));
    const d = deps();
    d.github.setHead(repo, 1, sha("b"));
    d.queue.failWith();

    await expect(processRunThroughTests(d, runId)).resolves.toMatchObject({ outcome: "stale_head", enqueued: false });
    const runs = await runsFor(pool, repo);
    expect(runs.map((r) => [r.headSha, r.status])).toEqual([
      [sha("a"), "superseded"],
      [sha("b"), "queued"],
    ]);
  });
});
