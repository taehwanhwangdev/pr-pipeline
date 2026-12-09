import assert from "node:assert/strict";
import { test } from "node:test";
import { slugify } from "./strings.ts";

test("slugify", () => {
  assert.equal(slugify("  Hello, World!  "), "hello-world");
});
