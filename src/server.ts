import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createPool } from "./db.js";
import { FakeRunQueue } from "./queue.js";

const config = loadConfig();
const pool = createPool(config.databaseUrl);
// U3에서 BullMQ 구현으로 바꾼다. 지금은 등록만 기록하는 가짜 큐.
const queue = new FakeRunQueue();

createApp({ config, pool, queue }).listen(config.port, () => {
  console.log(`listening on :${String(config.port)}`);
});
