import { describe, expect, it } from "vitest";
import { selectTests, testFileFor } from "./test-selection.js";

// 테스트 선정 (spec 5절). 순수 함수라 DB·파일 없이 exists만 흉내 낸다.

function existsIn(files: readonly string[]): (path: string) => boolean {
  const set = new Set(files);
  return (path) => set.has(path);
}

const REPO = existsIn(["src/math.test.ts", "src/strings.test.ts", "src/nested/deep.test.ts"]);

describe("testFileFor (이름 규칙)", () => {
  it("src/x.ts → src/x.test.ts, 같은 폴더", () => {
    expect(testFileFor("src/math.ts")).toBe("src/math.test.ts");
    expect(testFileFor("src/nested/deep.ts")).toBe("src/nested/deep.test.ts");
  });

  it("테스트 파일·코드가 아닌 파일·타입 선언은 대상 아님", () => {
    expect(testFileFor("src/math.test.ts")).toBeNull();
    expect(testFileFor("README.md")).toBeNull();
    expect(testFileFor("src/types.d.ts")).toBeNull();
  });
});

describe("selectTests", () => {
  it("T1 이름 규칙 매핑: 바뀐 코드 파일 → 같은 폴더의 테스트 파일", () => {
    expect(selectTests(["src/math.ts", "src/nested/deep.ts"], REPO)).toEqual({
      mode: "selected",
      testFiles: ["src/math.test.ts", "src/nested/deep.test.ts"],
      untestedFiles: [],
    });
  });

  it("바뀐 파일이 테스트 파일이면 그 자체를 포함, 코드와 테스트가 같이 바뀌어도 한 번만", () => {
    expect(selectTests(["src/strings.test.ts", "src/math.ts", "src/math.test.ts"], REPO)).toEqual({
      mode: "selected",
      testFiles: ["src/math.test.ts", "src/strings.test.ts"],
      untestedFiles: [],
    });
  });

  it("실제로 있는 파일만 선정: 지워진 테스트 파일은 빠지고, 테스트 없는 코드 파일은 따로 반환", () => {
    expect(selectTests(["src/math.ts", "src/removed.test.ts", "src/constants.ts"], REPO)).toEqual({
      mode: "selected",
      testFiles: ["src/math.test.ts"],
      untestedFiles: ["src/constants.ts"],
    });
  });

  it("T2 맞는 테스트 없음 → 전체 실행 + 테스트 없는 변경 파일 표시", () => {
    expect(selectTests(["src/constants.ts", "src/config.ts"], REPO)).toEqual({
      mode: "all",
      testFiles: [],
      untestedFiles: ["src/config.ts", "src/constants.ts"],
    });
  });

  it("코드가 아닌 파일만 바뀜 → 전체 실행, 테스트 없는 파일 목록에는 넣지 않음", () => {
    expect(selectTests(["README.md", "package.json"], REPO)).toEqual({
      mode: "all",
      testFiles: [],
      untestedFiles: [],
    });
  });

  it("바뀐 파일이 없음 → 전체 실행", () => {
    expect(selectTests([], REPO)).toEqual({ mode: "all", testFiles: [], untestedFiles: [] });
  });
});
