import { createHmac, timingSafeEqual } from "node:crypto";

const PREFIX = "sha256=";

/**
 * X-Hub-Signature-256 검증. 반드시 JSON 파싱 전 원본 본문으로 계산한다.
 * 길이가 다르면 timingSafeEqual을 부르지 않고 바로 불일치(길이가 다르면 예외를 던지므로).
 */
export function verifySignature(secret: string, rawBody: Buffer, header: string | undefined): boolean {
  if (secret === "" || header === undefined || !header.startsWith(PREFIX)) return false;
  const expected = Buffer.from(PREFIX + createHmac("sha256", secret).update(rawBody).digest("hex"), "utf8");
  const received = Buffer.from(header, "utf8");
  if (received.length !== expected.length) return false;
  return timingSafeEqual(received, expected);
}
