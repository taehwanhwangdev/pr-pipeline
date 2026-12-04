import pg from "pg";

// SQL은 repositories/에서 직접 작성한다. 여기서는 연결 풀만 만든다.
export function createPool(databaseUrl: string): pg.Pool {
  return new pg.Pool({ connectionString: databaseUrl });
}
