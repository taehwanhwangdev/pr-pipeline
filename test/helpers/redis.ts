import { randomUUID } from "node:crypto";

// Redis가 필요한 테스트는 docker compose의 Redis를 쓴다. 큐 이름은 테스트마다 달리해서 서로 겹치지 않게 한다.

export function testRedisUrl(): string {
  const url = process.env.REDIS_URL;
  return url === undefined || url === "" ? "redis://localhost:6379" : url;
}

export function uniqueQueueName(): string {
  return `test-runs-${randomUUID().slice(0, 8)}`;
}
