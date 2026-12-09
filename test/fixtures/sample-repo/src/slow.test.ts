import assert from "node:assert/strict";
import { test } from "node:test";
import { slowDouble } from "./slow.ts";

// 오래 걸리는 테스트: 테스트 실행 제한 시간 확인용
test("slowDouble", async () => {
  assert.equal(await slowDouble(21, 3000), 42);
});
