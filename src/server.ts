import { createApp } from "./app.js";
import { BullRunQueue } from "./bullmq-queue.js";
import { loadConfig } from "./config.js";
import { createPool } from "./db.js";

const config = loadConfig();
const pool = createPool(config.databaseUrl);
// 실제 실행은 BullMQ. 테스트는 createApp에 FakeRunQueue를 넘긴다.
const queue = new BullRunQueue({ redisUrl: config.redisUrl });

const server = createApp({ config, pool, queue }).listen(config.port, () => {
  console.log(`listening on :${String(config.port)}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    server.close();
    Promise.all([queue.close(), pool.end()]).catch((err: unknown) => {
      console.error("종료 실패", err);
      process.exitCode = 1;
    });
  });
}
