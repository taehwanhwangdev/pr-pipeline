import assert from "node:assert/strict";
import { test } from "node:test";
import { applyDiscount } from "./discount.ts";

// 일부러 실패하는 테스트 (discount.ts의 버그를 잡는다)
test("applyDiscount: 200원의 10% 할인은 180원", () => {
  assert.equal(applyDiscount(200, 10), 180);
});
