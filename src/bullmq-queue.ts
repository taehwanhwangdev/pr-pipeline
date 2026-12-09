import { Queue, type JobsOptions } from "bullmq";
import { RUN_QUEUE_NAME, jobIdForRun, type RunQueue } from "./queue.js";

/**
 * 작업 등록 옵션 (spec 3절).
 * - 완료·실패한 작업은 큐에서 바로 지운다. 남겨 두면 같은 ID 재등록이 조용히 무시되어
 *   수동 재처리·재조정 작업의 재등록이 동작하지 않는다. 처리 기록은 DB 시도 기록에 남긴다.
 * - attempts 1 = BullMQ 재시도 끔. 재시도는 LLM 호출 안에서만, 실패 처리는 상태 흐름이 맡는다.
 */
export const RUN_JOB_OPTIONS = {
  removeOnComplete: true,
  removeOnFail: true,
  attempts: 1,
} as const satisfies JobsOptions;

export interface BullRunQueueOptions {
  redisUrl: string;
  /** 테스트에서 다른 큐 이름을 쓰기 위한 옵션. 생략하면 RUN_QUEUE_NAME */
  queueName?: string;
}

/**
 * BullMQ 구현. 작업 ID는 run-<id>, 데이터는 비워 둔다(작업 ID만으로 충분).
 * 큐에 남아 있는(대기·처리 중) 같은 ID를 다시 넣으면 BullMQ가 무시한다.
 */
export class BullRunQueue implements RunQueue {
  readonly queue: Queue;

  constructor(options: BullRunQueueOptions) {
    this.queue = new Queue(options.queueName ?? RUN_QUEUE_NAME, {
      connection: {
        url: options.redisUrl,
        // Redis가 끊겨 있으면 다시 연결될 때까지 기다리지 않고 바로 실패한다.
        // 웹훅 응답은 10초 안에 해야 하고, 등록 실패는 재조정 작업이 메운다(spec 1절 6).
        enableOfflineQueue: false,
      },
    });
  }

  async enqueue(runId: string): Promise<void> {
    await this.queue.add("run", {}, { ...RUN_JOB_OPTIONS, jobId: jobIdForRun(runId) });
  }

  waitUntilReady(): Promise<void> {
    return this.queue.waitUntilReady().then(() => undefined);
  }

  close(): Promise<void> {
    return this.queue.close();
  }
}
