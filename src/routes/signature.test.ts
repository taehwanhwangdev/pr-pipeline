import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifySignature } from "./signature.js";

const secret = "s3cret";
const body = Buffer.from('{"hello":"world"}');
const valid = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

describe("verifySignature", () => {
  it("맞는 서명 → true", () => {
    expect(verifySignature(secret, body, valid)).toBe(true);
  });

  it("헤더 없음·접두어 다름·길이 다름 → false", () => {
    expect(verifySignature(secret, body, undefined)).toBe(false);
    expect(verifySignature(secret, body, valid.replace("sha256=", "sha1="))).toBe(false);
    expect(verifySignature(secret, body, `${valid}00`)).toBe(false);
    expect(verifySignature(secret, body, "sha256=")).toBe(false);
  });

  it("같은 길이의 다른 값 → false", () => {
    const last = valid.endsWith("0") ? "1" : "0";
    expect(verifySignature(secret, body, valid.slice(0, -1) + last)).toBe(false);
  });

  it("비밀 값이 다르거나 비어 있음 → false", () => {
    expect(verifySignature("other", body, valid)).toBe(false);
    expect(verifySignature("", body, valid)).toBe(false);
  });
});
