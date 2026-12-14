import { runner, type RunnerOption } from "node-pg-migrate";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

// 마이그레이션 롤백·재적용 확인. 다른 테스트가 같이 쓰는 테스트 DB를 롤백하면 안 되므로
// 같은 서버에 이 파일 전용 DB(<테스트 DB 이름에서 _test를 _migrate_test로>)를 따로 만들어 쓴다.

const CHECK_VIOLATION = "23514";
/** add-failure-reason 마이그레이션의 타임스탬프(파일 이름 앞부분). 롤백 기준점 */
const ADD_FAILURE_REASON_TIMESTAMP = 1796884096611;

let url: string;
let client: pg.Client | null = null;

function migrateOptions(direction: "up" | "down", count: number): RunnerOption {
  return {
    databaseUrl: url,
    dir: "migrations",
    migrationsTable: "pgmigrations",
    direction,
    count,
    log: () => undefined,
  };
}

async function connect(): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  return c;
}

async function hasFailureReasonColumn(): Promise<boolean> {
  const c = await connect();
  try {
    const res = await c.query(
      `SELECT 1 FROM information_schema.columns WHERE table_name = 'pipeline_runs' AND column_name = 'failure_reason'`,
    );
    return res.rowCount === 1;
  } finally {
    await c.end();
  }
}

beforeAll(async () => {
  const testUrl = new URL(inject("testDatabaseUrl"));
  const dbName = testUrl.pathname.slice(1).replace(/_test$/, "_migrate_test");
  if (!/^[a-z0-9_]+_migrate_test$/.test(dbName))
    throw new Error(`unexpected db name: ${dbName}`);

  const adminUrl = new URL(testUrl);
  adminUrl.pathname = "/postgres";
  const admin = new pg.Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  try {
    const found = await admin.query(
      "SELECT 1 FROM pg_database WHERE datname = $1",
      [dbName],
    );
    // 이름은 위에서 [a-z0-9_]로 검증했다
    if (found.rowCount === 0) await admin.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await admin.end();
  }

  const migrateUrl = new URL(testUrl);
  migrateUrl.pathname = `/${dbName}`;
  url = migrateUrl.toString();
  // 이전 실행이 어디서 멈췄든 깨끗한 상태에서 시작한다
  await runner(migrateOptions("down", Infinity));
  await runner(migrateOptions("up", Infinity));
});

afterAll(async () => {
  await client?.end();
});

describe("migrations", () => {
  it("add-failure-reason: 롤백하면 칸이 없어지고, 다시 적용하면 칸과 CHECK가 돌아온다", async () => {
    expect(await hasFailureReasonColumn()).toBe(true);

    // 이 마이그레이션과 그 뒤 마이그레이션을 최신 것부터 되돌린다(뒤에 마이그레이션이 늘어도 기준점은 그대로)
    await runner({
      ...migrateOptions("down", ADD_FAILURE_REASON_TIMESTAMP),
      timestamp: true,
    });
    expect(await hasFailureReasonColumn()).toBe(false);

    await runner(migrateOptions("up", Infinity));
    expect(await hasFailureReasonColumn()).toBe(true);

    client = await connect();
    await client.query("BEGIN");
    try {
      const ok = await client.query<{ id: string }>(
        `INSERT INTO pipeline_runs (repo, pr_number, head_sha, status, failure_reason)
         VALUES ('me/sample', 1, $1, 'failed', 'timeout') RETURNING id`,
        ["a".repeat(40)],
      );
      expect(ok.rows).toHaveLength(1);
      await expect(
        client.query(
          `INSERT INTO pipeline_runs (repo, pr_number, head_sha, status, failure_reason)
           VALUES ('me/sample', 2, $1, 'failed', 'oops')`,
          ["b".repeat(40)],
        ),
      ).rejects.toMatchObject({
        code: CHECK_VIOLATION,
        constraint: "pipeline_runs_failure_reason_check",
      });
    } finally {
      await client.query("ROLLBACK");
    }
  });
});
