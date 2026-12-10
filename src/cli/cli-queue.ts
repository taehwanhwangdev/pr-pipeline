import { BullRunQueue } from "../bullmq-queue.js";
import type { RunQueue } from "../queue.js";

// 일회 실행 명령용 큐. BullRunQueue는 연결 전 등록을 바로 실패시키므로(enableOfflineQueue: false)
// 등록할 때 연결을 기다리되, Redis가 내려가 있어도 명령이 끝나도록 기다리는 시간에 상한을 둔다.

const CONNECT_TIMEOUT_MS = 5_000;

export class CliRunQueue implements RunQueue {
  private readonly bull: BullRunQueue;
  private readonly ready: Promise<void>;

  constructor(redisUrl: string) {
    this.bull = new BullRunQueue({ redisUrl });
    this.ready = this.bull.waitUntilReady();
    // 등록을 부르지 않고 끝나는 경우에도 처리되지 않은 거부가 남지 않게 한다
    this.ready.catch(() => undefined);
  }

  async enqueue(runId: string): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Redis 연결 대기 시간 초과 (${String(CONNECT_TIMEOUT_MS)}ms)`));
      }, CONNECT_TIMEOUT_MS);
    });
    try {
      await Promise.race([this.ready, timeout]);
    } finally {
      clearTimeout(timer);
    }
    await this.bull.enqueue(runId);
  }

  close(): Promise<void> {
    return this.bull.close();
  }
}
