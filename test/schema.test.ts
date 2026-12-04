import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";

// 마이그레이션이 만든 제약이 의도대로 동작하는지 확인한다.
// 테스트마다 트랜잭션을 열고 끝나면 롤백해서 서로 영향을 주지 않는다.
// 여기 쓰인 INSERT/UPDATE는 제약 확인용 고정 데이터이고, 웹훅·상태 전이 SQL이 아니다.

const UNIQUE_VIOLATION = "23505";
const CHECK_VIOLATION = "23514";

const run = { repo: "me/sample", prNumber: 1, headSha: "a".repeat(40) };

let client: pg.Client;

beforeAll(async () => {
  client = new pg.Client({ connectionString: inject("testDatabaseUrl") });
  await client.connect();
});

afterAll(async () => {
  await client.end();
});

beforeEach(async () => {
  await client.query("BEGIN");
});

afterEach(async () => {
  await client.query("ROLLBACK");
});

async function insertRun(status: string): Promise<string> {
  const res = await client.query<{ id: string }>(
    `INSERT INTO pipeline_runs (repo, pr_number, head_sha, status)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [run.repo, run.prNumber, run.headSha, status],
  );
  const id = res.rows[0]?.id;
  if (id === undefined) throw new Error("insert returned no row");
  return id;
}

async function setStatus(id: string, status: string): Promise<void> {
  await client.query("UPDATE pipeline_runs SET status = $2 WHERE id = $1", [id, status]);
}

describe("pipeline_runs 부분 유니크 (repo, pr_number, head_sha) WHERE status <> 'superseded'", () => {
  it("(a) 같은 값으로 queued 두 줄 → 두 번째 실패", async () => {
    await insertRun("queued");
    await expect(insertRun("queued")).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
      constraint: "pipeline_runs_repo_pr_sha_active_key",
    });
  });

  it("(b) 첫 줄을 superseded로 바꾼 뒤 같은 값으로 새 줄 → 성공", async () => {
    const first = await insertRun("queued");
    await setStatus(first, "superseded");
    const second = await insertRun("queued");
    expect(second).not.toBe(first);
  });

  it("(c) 첫 줄이 approved면 같은 값으로 새 줄 → 실패", async () => {
    const first = await insertRun("queued");
    await setStatus(first, "approved");
    await expect(insertRun("queued")).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
      constraint: "pipeline_runs_repo_pr_sha_active_key",
    });
  });
});

describe("pipeline_runs 상태 CHECK", () => {
  it("(d) CHECK에 없는 status → 실패", async () => {
    await expect(insertRun("running")).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "pipeline_runs_status_check",
    });
  });
});
