import assert from "node:assert/strict";
import { test } from "node:test";
import { add, clamp } from "./math.ts";

test("add", () => {
  assert.equal(add(2, 3), 5);
});

test("clamp", () => {
  assert.equal(clamp(15, 0, 10), 10);
  assert.equal(clamp(-1, 0, 10), 0);
  assert.equal(clamp(5, 0, 10), 5);
});
