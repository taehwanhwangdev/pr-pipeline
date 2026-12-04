import { existsSync } from "node:fs";
import { runner } from "node-pg-migrate";
import pg from "pg";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    testDatabaseUrl: string;
  }
}

// 테스트 DB 준비: 개발 DB와 분리된 *_test DB를 만들고, 마이그레이션 롤백 → 적용을 한 번씩 돌린다.
export default async function setup(project: TestProject): Promise<void> {
  if (existsSync(".env")) process.loadEnvFile(".env");

  const url = process.env.TEST_DATABASE_URL;
  if (url === undefined || url === "") {
    throw new Error("TEST_DATABASE_URL이 없습니다 (.env.example 참고)");
  }
  const dbName = new URL(url).pathname.slice(1);
  // 실수로 개발 DB를 비우지 않도록 막는다
  if (url === process.env.DATABASE_URL || !/^[a-z0-9_]+_test$/.test(dbName)) {
    throw new Error(`TEST_DATABASE_URL은 개발 DB와 달라야 하고 이름이 _test로 끝나야 합니다: ${dbName}`);
  }

  await createDatabaseIfMissing(url, dbName);

  const options = {
    databaseUrl: url,
    dir: "migrations",
    migrationsTable: "pgmigrations",
    count: Infinity,
    log: () => undefined,
  };
  await runner({ ...options, direction: "down" });
  await runner({ ...options, direction: "up" });

  project.provide("testDatabaseUrl", url);
}

async function createDatabaseIfMissing(url: string, dbName: string): Promise<void> {
  const adminUrl = new URL(url);
  adminUrl.pathname = "/postgres";
  const client = new pg.Client({ connectionString: adminUrl.toString() });
  await client.connect();
  try {
    const found = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [dbName]);
    if (found.rowCount === 0) {
      // 이름은 위에서 [a-z0-9_]로 검증했다
      await client.query(`CREATE DATABASE "${dbName}"`);
    }
  } finally {
    await client.end();
  }
}
