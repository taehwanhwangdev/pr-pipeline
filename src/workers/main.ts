import { loadWorkerConfig } from "../config.js";
import { createPool } from "../db.js";
import { FakeClassifier } from "../services/classifier.js";
import { processRun } from "../services/run-pipeline.js";
import { createRunWorker } from "./run-worker.js";

// npm run worker. 분류는 아직 가짜(U6에서 실제 구현).

const config = loadWorkerConfig();
const pool = createPool(config.databaseUrl);
const classifier = new FakeClassifier();
const log = (message: string, error?: unknown): void => {
  if (error === undefined) console.log(message);
  else console.error(message, error);
};

const worker = createRunWorker({
  redisUrl: config.redisUrl,
  process: (runId) => processRun({ pool, classifier, log }, runId),
  log,
});
log("worker started");

async function shutdown(signal: string): Promise<void> {
  log(`${signal}: 처리 중인 작업이 끝나면 종료`);
  await worker.close();
  await pool.end();
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    shutdown(signal).catch((err: unknown) => {
      log("종료 실패", err);
      process.exitCode = 1;
    });
  });
}
