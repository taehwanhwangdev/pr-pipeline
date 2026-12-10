import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startReconcileLoop } from "./reconcile-loop.js";

// 주기 실행: 가짜 타이머로 확인한다(실제로 기다리지 않음).

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("startReconcileLoop", () => {
  it("주기마다 1회 실행한다", async () => {
    const runOnce = vi.fn(() => Promise.resolve());
    const loop = startReconcileLoop({ intervalMs: 1000, runOnce, log: () => undefined });

    await vi.advanceTimersByTimeAsync(3000);
    expect(runOnce).toHaveBeenCalledTimes(3);

    await loop.stop();
    await vi.advanceTimersByTimeAsync(3000);
    expect(runOnce).toHaveBeenCalledTimes(3);
  });

  it("이전 회차가 안 끝났으면 이번 회차는 건너뛴다", async () => {
    let finish: () => void = () => undefined;
    const runOnce = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const logs: string[] = [];
    const loop = startReconcileLoop({ intervalMs: 1000, runOnce, log: (m) => logs.push(m) });

    await vi.advanceTimersByTimeAsync(3000);
    expect(runOnce).toHaveBeenCalledTimes(1);
    expect(logs.filter((m) => m.includes("건너뜀"))).toHaveLength(2);

    finish();
    await vi.advanceTimersByTimeAsync(1000);
    expect(runOnce).toHaveBeenCalledTimes(2);

    finish();
    await loop.stop();
  });

  it("한 회차가 실패해도 다음 회차는 실행한다", async () => {
    const runOnce = vi.fn().mockRejectedValueOnce(new Error("db down")).mockResolvedValue(undefined);
    const errors: unknown[] = [];
    const loop = startReconcileLoop({
      intervalMs: 1000,
      runOnce,
      log: (_m, err) => {
        if (err !== undefined) errors.push(err);
      },
    });

    await vi.advanceTimersByTimeAsync(2000);
    expect(runOnce).toHaveBeenCalledTimes(2);
    expect(errors).toHaveLength(1);

    await loop.stop();
  });
});
