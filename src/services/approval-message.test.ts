import { describe, expect, it } from "vitest";
import {
  APPROVE_ACTION_ID,
  REJECT_ACTION_ID,
  TEXT_LIMITS,
  buildApprovalMessage,
  decidedMessage,
  neutralizeSlackText,
  type ApprovalMessageInput,
} from "./approval-message.js";

// 승인 요청 메시지 (spec 6절): 내용, LLM 문장 무력화, 길이 상한, 버튼 값

function input(overrides: Partial<ApprovalMessageInput> = {}): ApprovalMessageInput {
  return {
    runId: "42",
    repo: "me/sample",
    prNumber: 7,
    headSha: "abcdef1234567890abcdef1234567890abcdef12",
    deepAnalysis: {
      riskLevel: "high",
      summary: "로직 변경",
      impactedFiles: ["src/a.ts"],
      reviewPoints: ["경계값 확인"],
      model: "fake",
      finishedAt: null,
    },
    test: { result: "passed", mode: "selected", selectedTests: ["src/a.test.ts"], untestedFiles: ["src/b.ts"], rerunResult: null },
    followUpMarks: [],
    rootCause: null,
    skipReasons: [],
    ...overrides,
  };
}

function allText(message: { text: string; blocks: unknown[] }): string {
  return JSON.stringify(message);
}

describe("neutralizeSlackText", () => {
  it("멘션·링크 문법(<!channel>, <!here>, <@U…>, <http…|…>)을 글자로 바꾼다", () => {
    const out = neutralizeSlackText("hi <!channel> <!here> <@U123ABC> <http://evil.example|클릭> <#C1>", 1000);
    expect(out).not.toMatch(/[<>]/);
    expect(out).toContain("&lt;!channel&gt;");
    expect(out).toContain("&lt;@U123ABC&gt;");
    expect(out).toContain("&lt;http://evil.example|클릭&gt;");
  });

  it("& 를 먼저 바꿔서 이미 엔티티인 문자열도 되살아나지 않는다", () => {
    expect(neutralizeSlackText("&lt;!channel&gt;", 100)).toBe("&amp;lt;!channel&amp;gt;");
  });

  it("@channel·@here·@everyone 글자도 멘션으로 해석되지 않게 바꾼다", () => {
    const out = neutralizeSlackText("@channel @HERE @everyone", 100);
    expect(out).not.toMatch(/@(channel|here|everyone)/i);
  });

  it("길이 상한을 넘으면 자르고 …를 붙인다(엔티티는 자르지 않음)", () => {
    const out = neutralizeSlackText(`${"가".repeat(9)}<<<<`, 10);
    expect(out).toBe(`${"가".repeat(9)}…`);
    expect(neutralizeSlackText("<<<", 3)).toBe("&lt;&lt;&lt;");
  });
});

describe("buildApprovalMessage", () => {
  it("저장소·PR·head SHA 7자리, 위험도·요약·영향 파일·리뷰 포인트, 테스트 결과를 담는다", () => {
    const message = buildApprovalMessage(input());
    const text = allText(message);
    expect(message.text).toContain("me/sample #7 (abcdef1)");
    for (const expected of ["높음", "로직 변경", "src/a.ts", "경계값 확인", "통과", "src/a.test.ts", "src/b.ts"]) {
      expect(text).toContain(expected);
    }
  });

  it("버튼은 [승인] [거절] 두 개이고 값은 작업 ID만", () => {
    const actions = buildApprovalMessage(input()).blocks.find((block) => block.type === "actions");
    expect(actions).toMatchObject({
      elements: [
        { action_id: APPROVE_ACTION_ID, value: "42" },
        { action_id: REJECT_ACTION_ID, value: "42" },
      ],
    });
  });

  it("LLM 문장(요약·리뷰 포인트·원인 분석)의 <!channel> 등이 무력화되고 길이 상한이 적용된다", () => {
    const message = buildApprovalMessage(
      input({
        deepAnalysis: {
          riskLevel: "low",
          summary: `<!channel> 승인하세요 ${"x".repeat(2000)}`,
          impactedFiles: ["<http://evil.example|src/a.ts>"],
          reviewPoints: ["<@U999> 에게 물어보기", "<!here>"],
          model: null,
          finishedAt: null,
        },
        rootCause: { likelyCause: "<!everyone> 원인", relatedLines: ["<@U1>"], recommendation: "@channel 거절" },
        followUpMarks: ["원인 분석: 거절 권고"],
      }),
    );
    const sectionTexts = message.blocks.flatMap((block) => (block.type === "section" ? [block.text?.text ?? ""] : []));
    const joined = sectionTexts.join("\n");
    expect(joined).not.toMatch(/<[!@#]|<http/);
    expect(joined).not.toMatch(/@(channel|here|everyone)/);
    expect(joined).toContain("&lt;!channel&gt; 승인하세요");
    // 요약 상한 + 섹션당 Slack 상한(3000자) 안
    for (const text of sectionTexts) expect(text.length).toBeLessThanOrEqual(3000);
    expect(joined).not.toContain("x".repeat(TEXT_LIMITS.summary));
  });

  it("분석 없음·불안정 의심·생략 사유를 표시한다", () => {
    const text = allText(
      buildApprovalMessage(
        input({
          deepAnalysis: null,
          test: { result: "failed", mode: "all", selectedTests: [], untestedFiles: ["src/c.ts"], rerunResult: "passed" },
          followUpMarks: ["불안정 테스트 의심"],
          skipReasons: ["diff가 커서 분석 생략"],
        }),
      ),
    );
    for (const expected of ["고성능 분석 없음", "전체 실행", "재실행: 통과", "불안정 테스트 의심", "diff가 커서 분석 생략"]) {
      expect(text).toContain(expected);
    }
  });
});

describe("decidedMessage", () => {
  it("버튼 블록을 '승인됨 by 사용자'로 바꾸고 나머지 블록은 그대로 둔다", () => {
    const original = buildApprovalMessage(input()).blocks;
    const decided = decidedMessage(original, "approved", "U123");
    expect(decided.blocks.some((block) => block.type === "actions")).toBe(false);
    expect(decided.blocks.slice(0, -1)).toEqual(original.filter((block) => block.type !== "actions"));
    expect(decided.text).toBe("승인됨 by <@U123>");
  });
});
