import { describe, expect, it } from "vitest";
import { parseAllowedLogins } from "./config.js";
import { checkOwnerAllowed, formatResult } from "./preflight.js";

describe("checkOwnerAllowed", () => {
  it("소유자가 허용 목록에 있으면 성공 (대소문자 무시)", () => {
    const result = checkOwnerAllowed("SampleOwner/sample", parseAllowedLogins("other, sampleowner"));
    expect(result).toEqual({ name: "ALLOWED_GITHUB_LOGINS에 저장소 소유자", ok: true, detail: "소유자 포함됨" });
  });

  it("예시값만 있으면 실패, 출력에 소유자 이름·허용 목록 값을 싣지 않는다", () => {
    const result = checkOwnerAllowed("sampleowner/sample", parseAllowedLogins("me"));
    expect(result.ok).toBe(false);
    expect(result.detail).toBe("소유자 포함 안 됨");
    const line = formatResult(result);
    expect(line).not.toContain("sampleowner");
    expect(line).not.toContain("me,");
    expect(line).toBe("[실패] ALLOWED_GITHUB_LOGINS에 저장소 소유자 (소유자 포함 안 됨)");
  });

  it("저장소 이름 형식이 틀리면 실패", () => {
    expect(checkOwnerAllowed("no-slash", parseAllowedLogins("no-slash")).ok).toBe(false);
  });
});
