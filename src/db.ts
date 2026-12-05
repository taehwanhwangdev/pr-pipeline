import pg from "pg";

// SQL은 repositories/에서 직접 작성한다. 여기서는 연결 풀과 트랜잭션 경계만 다룬다.
export function createPool(databaseUrl: string): pg.Pool {
  return new pg.Pool({ connectionString: databaseUrl });
}

/**
 * 연결 하나를 빌려 BEGIN → fn → COMMIT. fn이나 COMMIT이 실패하면 ROLLBACK 후 오류를 다시 던진다.
 * 연결은 finally에서 항상 돌려준다. ROLLBACK마저 실패한 연결은 상태를 믿을 수 없으므로 풀에서 버린다.
 */
export async function withTransaction<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let brokenConnection: Error | undefined;
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackErr) {
      brokenConnection = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
    }
    throw err;
  } finally {
    client.release(brokenConnection);
  }
}
