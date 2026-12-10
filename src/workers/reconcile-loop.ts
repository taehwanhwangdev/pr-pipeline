// 재조정 작업 주기 실행 (spec 3절). 워커 프로세스에서 intervalMs마다 runOnce를 1회 부른다.
// 이전 회차가 아직 안 끝났으면 이번 회차는 건너뛴다(겹쳐 돌지 않게).

export interface ReconcileLoopOptions {
  intervalMs: number;
  runOnce: () => Promise<unknown>;
  log: (message: string, error?: unknown) => void;
}

export interface ReconcileLoop {
  /** 다음 회차부터 멈추고, 진행 중인 회차가 있으면 끝날 때까지 기다린다 */
  stop(): Promise<void>;
}

export function startReconcileLoop(options: ReconcileLoopOptions): ReconcileLoop {
  let running: Promise<void> | null = null;

  const tick = (): void => {
    if (running !== null) {
      options.log("재조정 작업: 이전 회차가 아직 진행 중이라 이번 회차는 건너뜀");
      return;
    }
    running = options
      .runOnce()
      .then(
        () => undefined,
        (err: unknown) => {
          options.log("재조정 작업 실패, 다음 회차에 다시 시도", err);
        },
      )
      .finally(() => {
        running = null;
      });
  };

  const timer = setInterval(tick, options.intervalMs);

  return {
    async stop() {
      clearInterval(timer);
      if (running !== null) await running;
    },
  };
}
