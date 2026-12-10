import { loadQueueClientConfig } from "../config.js";
import { createPool } from "../db.js";
import { requeueRun } from "../services/requeue.js";
import { CliRunQueue } from "./cli-queue.js";

// npm run requeue -- <작업 ID>: 실패한 작업을 대기로 돌리고 큐에 등록한다 (spec 3절).
// 종료 코드: 0 = 대기로 돌림(큐 등록 실패 포함, 재조정 작업이 다시 등록함) / 1 = 실패 상태가 아님·없는 작업·입력 오류

const runId = process.argv[2];
if (runId === undefined || !/^\d+$/.test(runId)) {
  console.error("사용법: npm run requeue -- <작업 ID(숫자)>");
  process.exit(1);
}

const config = loadQueueClientConfig();
const pool = createPool(config.databaseUrl);
const queue = new CliRunQueue(config.redisUrl);

let exitCode = 1;
try {
  const result = await requeueRun({ pool, queue }, runId);
  switch (result.outcome) {
    case "requeued":
      console.log(`run ${runId}: 실패 → 대기, 재분석 횟수 0, 큐 등록 완료`);
      exitCode = 0;
      break;
    case "enqueue_failed":
      console.warn(
        `run ${runId}: 실패 → 대기, 재분석 횟수 0. 큐 등록은 실패했지만 대기 상태라 재조정 작업이 다시 등록함`,
        result.error,
      );
      exitCode = 0;
      break;
    case "not_failed":
      console.error(`run ${runId}: 실패 상태가 아니라서 바꾸지 않음 (현재 상태: ${result.status})`);
      break;
    case "not_found":
      console.error(`run ${runId}: 없는 작업`);
      break;
  }
} catch (err) {
  console.error(`run ${runId}: 재처리 실패`, err);
} finally {
  await Promise.allSettled([queue.close(), pool.end()]);
}
process.exit(exitCode);
