import { setTimeout as sleep } from "node:timers/promises";

export async function slowDouble(value: number, delayMs: number): Promise<number> {
  await sleep(delayMs);
  return value * 2;
}
