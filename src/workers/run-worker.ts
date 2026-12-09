import { Worker } from "bullmq";
import { RUN_QUEUE_NAME, runIdFromJobId } from "../queue.js";

// BullMQ 워커: 큐에서 run-<id>를 받아 process(runId)를 부른다. 흐름과 판단은 services/run-pipeline.ts.

export interface RunWorkerOptions {
  redisUrl: string;
  /** 작업 하나 처리. 보통 (runId) => processRun(deps, runId) */
  process: (runId: string) => Promise<unknown>;
  log: (message: string, error?: unknown) => void;
  /** 테스트에서 다른 큐 이름을 쓰기 위한 옵션. 생략하면 RUN_QUEUE_NAME */
  queueName?: string;
}

export function createRunWorker(options: RunWorkerOptions): Worker {
  const worker = new Worker(
    options.queueName ?? RUN_QUEUE_NAME,
    async (job) => {
      const runId = runIdFromJobId(job.id);
      if (runId === null) {
        options.log(`형식이 다른 작업 ID라서 건너뜀: ${String(job.id)}`);
        return;
      }
      await options.process(runId);
    },
    {
      // 워커 연결은 블로킹 명령을 쓰므로 BullMQ가 maxRetriesPerRequest: null을 요구한다
      connection: { url: options.redisUrl, maxRetriesPerRequest: null },
    },
  );
  worker.on("failed", (job, err) => {
    // 재시도는 꺼져 있다(attempts 1). 작업은 처리 중 상태로 남고 재조정 작업(U4)이 시간 초과로 실패 처리한다.
    options.log(`작업 처리 실패: ${String(job?.id)}`, err);
  });
  worker.on("error", (err) => {
    options.log("워커 오류", err);
  });
  return worker;
}
