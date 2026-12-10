import { loadReconcileConfig } from "../config.js";
import { createPool } from "../db.js";
import { reconcileOnce } from "../services/reconcile.js";
import { CliRunQueue } from "./cli-queue.js";

// npm run reconcile: 재조정 작업을 1회만 실행한다 (주기 실행은 워커 프로세스가 한다).

const config = loadReconcileConfig();
const pool = createPool(config.databaseUrl);
const queue = new CliRunQueue(config.redisUrl);
const log = (message: string, error?: unknown): void => {
  if (error === undefined) console.log(message);
  else console.error(message, error);
};

let exitCode = 0;
try {
  const result = await reconcileOnce(
    { pool, queue, log },
    { stuckRunTimeoutMs: config.stuckRunTimeoutMs, queuedAgeMs: config.reconcileQueuedAgeMs },
  );
  log(
    `재조정 작업 완료: 실패 처리 ${String(result.failed.length)}, 손 뗌 ${String(result.skipped.length)}, ` +
      `재등록 ${String(result.requeued.length)}, 재등록 실패 ${String(result.enqueueFailed.length)}`,
  );
  if (result.enqueueFailed.length > 0) exitCode = 1;
} catch (err) {
  log("재조정 작업 실패", err);
  exitCode = 1;
} finally {
  await Promise.allSettled([queue.close(), pool.end()]);
}
process.exit(exitCode);
