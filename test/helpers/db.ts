import { setTimeout as sleep } from "node:timers/promises";
import type pg from "pg";

// 테스트에서 결과를 확인하는 조회와 고정 데이터 준비. 웹훅·상태 전이 SQL(직접 작성 영역)이 아니다.

export const TERMINAL_STATUSES: readonly string[] = ["approved", "rejected", "failed", "superseded"];

export interface RunRow {
  id: string;
  prNumber: number;
  headSha: string;
  status: string;
}

export async function runsFor(pool: pg.Pool, repo: string): Promise<RunRow[]> {
  const res = await pool.query<RunRow>(
    `SELECT id, pr_number AS "prNumber", head_sha AS "headSha", status
       FROM pipeline_runs WHERE repo = $1 ORDER BY id`,
    [repo],
  );
  return res.rows;
}

export function activeRuns(runs: RunRow[]): RunRow[] {
  return runs.filter((run) => !TERMINAL_STATUSES.includes(run.status));
}

export interface DeliveryRow {
  deliveryId: string;
  event: string;
  action: string | null;
  repo: string | null;
  outcome: string;
}

export async function deliveriesById(pool: pg.Pool, deliveryId: string): Promise<DeliveryRow[]> {
  const res = await pool.query<DeliveryRow>(
    `SELECT delivery_id AS "deliveryId", event, action, repo, outcome
       FROM webhook_deliveries WHERE delivery_id = $1`,
    [deliveryId],
  );
  return res.rows;
}

/** W9 준비용: 작업을 특정 상태로 만들어 둔다 (워커가 승인까지 끝낸 상황 흉내) */
export async function forceRunStatus(pool: pg.Pool, runId: string, status: string): Promise<void> {
  await pool.query("UPDATE pipeline_runs SET status = $2 WHERE id = $1", [runId, status]);
}

/**
 * 이 풀에서 새로 연 연결의 query마다 지연을 넣는다. 동시성 테스트에서 두 트랜잭션이
 * 서로 끼어들 틈을 넓혀서, 잠금이 없으면 거의 확실히 겹치게 만든다(타이밍 운에 덜 기대도록).
 */
export function delayEveryQuery(pool: pg.Pool, ms: number): void {
  pool.on("connect", (client) => {
    const original = client.query.bind(client) as (...args: unknown[]) => unknown;
    const delayed = async (...args: unknown[]): Promise<unknown> => {
      await sleep(ms);
      return original(...args);
    };
    client.query = delayed as typeof client.query;
  });
}

/** 상태 전이·워커 테스트 준비용: 원하는 상태의 작업 1개를 바로 만든다. 새 작업 id를 돌려준다. */
export async function insertRunWithStatus(
  pool: pg.Pool,
  repo: string,
  status: string,
  headSha: string = "a".repeat(40),
): Promise<string> {
  const res = await pool.query<{ id: string }>(
    `INSERT INTO pipeline_runs (repo, pr_number, head_sha, status) VALUES ($1, 1, $2, $3) RETURNING id`,
    [repo, headSha, status],
  );
  const id = res.rows[0]?.id;
  if (id === undefined) throw new Error("insert returned no row");
  return id;
}

export interface RunStatusRow {
  status: string;
  statusChangedAt: Date;
}

export async function runStatus(pool: pg.Pool, runId: string): Promise<RunStatusRow> {
  const res = await pool.query<RunStatusRow>(
    `SELECT status, status_changed_at AS "statusChangedAt" FROM pipeline_runs WHERE id = $1`,
    [runId],
  );
  const row = res.rows[0];
  if (row === undefined) throw new Error(`run ${runId} not found`);
  return row;
}
