import { describe, expect, it } from "vitest";
import {
  ALLOWED_TRANSITIONS,
  DisallowedTransitionError,
  PROCESSING_STATUSES,
  RUN_STATUSES,
  TERMINAL_STATUSES,
  assertAllowedTransition,
  isAllowedTransition,
  type RunStatus,
} from "./run-status.js";

// spec 2절 전이 표가 코드 상수와 맞는지 (DB 없이). DB까지 가는 S1~S4는 services/run-status-service.test.ts.

const ACTIVE = RUN_STATUSES.filter((s) => !TERMINAL_STATUSES.includes(s));

describe("허용 전이 목록 (spec 2절)", () => {
  it("전이 표의 모든 줄이 허용된다", () => {
    const table: [RunStatus, RunStatus][] = [
      ["queued", "classifying"],
      ["classifying", "awaiting_approval"],
      ["classifying", "testing"],
      ["classifying", "analyzing"],
      ["analyzing", "testing"],
      ["analyzing", "awaiting_approval"],
      ["testing", "awaiting_approval"],
      ["testing", "analyzing"],
      ["awaiting_approval", "approved"],
      ["awaiting_approval", "rejected"],
      ...ACTIVE.map((s): [RunStatus, RunStatus] => [s, "superseded"]),
      ...PROCESSING_STATUSES.map((s): [RunStatus, RunStatus] => [s, "failed"]),
      ["failed", "queued"],
    ];
    for (const [from, to] of table) {
      expect(isAllowedTransition(from, to), `${from} → ${to}`).toBe(true);
    }
    const allowedCount = Object.values(ALLOWED_TRANSITIONS).reduce((n, next) => n + next.length, 0);
    expect(allowedCount).toBe(new Set(table.map(([f, t]) => `${f}>${t}`)).size);
  });

  it("S1 표에 없는 전이는 거부된다", () => {
    const disallowed: [RunStatus, RunStatus][] = [
      ["queued", "testing"],
      ["queued", "awaiting_approval"],
      ["queued", "failed"],
      ["classifying", "queued"],
      ["testing", "classifying"],
      ["awaiting_approval", "failed"],
      ["awaiting_approval", "testing"],
      ["queued", "queued"],
    ];
    for (const [from, to] of disallowed) {
      expect(isAllowedTransition(from, to), `${from} → ${to}`).toBe(false);
      expect(() => {
        assertAllowedTransition(from, to);
      }).toThrow(DisallowedTransitionError);
    }
  });

  it("S3 밀려남에서는 어디로도 갈 수 없다", () => {
    expect(ALLOWED_TRANSITIONS.superseded).toEqual([]);
  });

  it("S4 끝 상태는 바뀌지 않는다 (실패 → 대기 CLI 제외)", () => {
    for (const from of TERMINAL_STATUSES) {
      const expected = from === "failed" ? ["queued"] : [];
      expect(ALLOWED_TRANSITIONS[from], from).toEqual(expected);
    }
  });
});
