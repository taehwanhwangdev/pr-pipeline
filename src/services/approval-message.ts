import type { types } from "@slack/bolt";
import type { StoredDeepAnalysis } from "../repositories/attempt-repository.js";

// 승인 요청 메시지 (spec 6절). Slack Block Kit JSON만 만든다(전송은 approval-notifier.ts·slack-app.ts).
// LLM이 만든 문장과 PR에서 온 값(파일 경로 등)은 전부 neutralizeSlackText를 거친다:
// Slack 멘션·링크 문법(<!channel>, <!here>, <@U…>, <http…|…>)을 글자 그대로 보이게 바꾸고 항목별 길이 상한을 둔다.
// LLM 출력은 추천일 뿐이므로 버튼이나 다음 행동을 바꾸지 않는다(spec 4절 프롬프트 인젝션 대응).

export type SlackBlock = types.KnownBlock;

/** 버튼 action_id. 버튼 값(value)에는 작업 ID만 넣는다 */
export const APPROVE_ACTION_ID = "approve_run";
export const REJECT_ACTION_ID = "reject_run";
export const APPROVAL_ACTIONS_BLOCK_ID = "approval_actions";

/** 항목별 길이 상한(글자 수) [임시] */
export const TEXT_LIMITS = {
  summary: 500,
  item: 200,
  likelyCause: 500,
  recommendation: 300,
  /** 목록 항목 최대 개수 */
  listItems: 10,
} as const;

/**
 * Slack mrkdwn에 넣을 문자열을 무력화한다.
 * - 길이 상한을 먼저 적용한다(이스케이프한 뒤 자르면 &lt; 같은 엔티티가 잘린다). 글자(code point) 단위
 * - & < > 를 엔티티로 바꾼다: <!channel>, <!here>, <@U…>, <#C…>, <http…|…> 가 전부 글자로만 보인다
 * - @channel·@here·@everyone 글자에는 폭 없는 공백을 넣는다(link_names로 해석되는 경우 대비)
 */
export function neutralizeSlackText(raw: string, maxLength: number): string {
  const chars = Array.from(raw);
  const cut = chars.length > maxLength ? `${chars.slice(0, Math.max(0, maxLength - 1)).join("")}…` : raw;
  return cut
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/@(channel|here|everyone)\b/gi, "@​$1");
}

/** 테스트 결과 (test_run 시도 기록 + 재실행 결과) */
export interface ApprovalTestSummary {
  result: string;
  mode: "selected" | "all" | null;
  selectedTests: string[];
  untestedFiles: string[];
  rerunResult: string | null;
}

/** 원인 분석 결과 (LLM 문장) */
export interface ApprovalRootCause {
  likelyCause: string;
  relatedLines: string[];
  recommendation: string;
}

export interface ApprovalMessageInput {
  runId: string;
  repo: string;
  prNumber: number;
  headSha: string;
  deepAnalysis: StoredDeepAnalysis | null;
  test: ApprovalTestSummary | null;
  /** 불안정 의심·거절 권고·시간 초과·재분석 상한 등 표시 */
  followUpMarks: string[];
  rootCause: ApprovalRootCause | null;
  /** 문서만 변경·diff 상한·하루 호출 상한 등 생략 사유 */
  skipReasons: string[];
}

export interface ApprovalMessage {
  /** 알림·접근성용 대체 텍스트 */
  text: string;
  blocks: SlackBlock[];
}

const RISK_LABELS: Readonly<Record<StoredDeepAnalysis["riskLevel"], string>> = {
  low: "낮음",
  medium: "중간",
  high: "높음",
};

const TEST_RESULT_LABELS: Readonly<Record<string, string>> = {
  passed: "통과",
  failed: "실패",
  timed_out: "시간 초과",
};

function plain(value: string, max: number = TEXT_LIMITS.item): string {
  return neutralizeSlackText(value, max);
}

function list(values: readonly string[], max: number = TEXT_LIMITS.item): string {
  if (values.length === 0) return "없음";
  const shown = values.slice(0, TEXT_LIMITS.listItems).map((value) => `• ${plain(value, max)}`);
  const rest = values.length - shown.length;
  return [...shown, ...(rest > 0 ? [`… 외 ${String(rest)}개`] : [])].join("\n");
}

function section(text: string): SlackBlock {
  return { type: "section", text: { type: "mrkdwn", text } };
}

function testResultLabel(result: string): string {
  return TEST_RESULT_LABELS[result] ?? plain(result, 40);
}

export function buildApprovalMessage(input: ApprovalMessageInput): ApprovalMessage {
  const sha7 = input.headSha.slice(0, 7);
  const title = `${plain(input.repo)} #${String(input.prNumber)} (${plain(sha7, 7)})`;
  const blocks: SlackBlock[] = [section(`*승인 요청* ${title}\n작업 ID: ${plain(input.runId, 40)}`)];

  const deep = input.deepAnalysis;
  if (deep === null) {
    blocks.push(section("*분석*\n고성능 분석 없음"));
  } else {
    // DB에서 읽은 값이라 정해진 세 값이 아닐 수 있다
    const risk = (RISK_LABELS as Readonly<Record<string, string | undefined>>)[deep.riskLevel];
    blocks.push(
      section(
        [
          `*위험도*: ${risk ?? plain(deep.riskLevel, 20)}`,
          `*요약*\n${plain(deep.summary, TEXT_LIMITS.summary)}`,
        ].join("\n"),
      ),
      section(`*영향 파일*\n${list(deep.impactedFiles)}`),
      section(`*리뷰 포인트*\n${list(deep.reviewPoints)}`),
    );
  }

  const test = input.test;
  if (test === null) {
    blocks.push(section("*테스트*\n실행하지 않음"));
  } else {
    const lines = [
      `*테스트*: ${testResultLabel(test.result)}${test.mode === "all" ? " (맞는 테스트가 없어 전체 실행)" : ""}`,
    ];
    if (test.rerunResult !== null) lines.push(`실패한 테스트 재실행: ${testResultLabel(test.rerunResult)}`);
    lines.push(`실행한 테스트\n${test.mode === "all" ? "전체" : list(test.selectedTests)}`);
    lines.push(`테스트 없는 변경 파일\n${list(test.untestedFiles)}`);
    blocks.push(section(lines.join("\n")));
  }

  const notes: string[] = [];
  if (input.followUpMarks.length > 0) notes.push(`*표시*: ${input.followUpMarks.map((m) => plain(m, 60)).join(", ")}`);
  if (input.rootCause !== null) {
    notes.push(
      `*원인 분석*\n${plain(input.rootCause.likelyCause, TEXT_LIMITS.likelyCause)}`,
      `*관련 줄*\n${list(input.rootCause.relatedLines)}`,
      `*권고*\n${plain(input.rootCause.recommendation, TEXT_LIMITS.recommendation)}`,
    );
  }
  if (input.skipReasons.length > 0) notes.push(`*생략 사유*\n${list(input.skipReasons)}`);
  if (notes.length > 0) blocks.push(section(notes.join("\n")));

  blocks.push({
    type: "actions",
    block_id: APPROVAL_ACTIONS_BLOCK_ID,
    elements: [
      {
        type: "button",
        action_id: APPROVE_ACTION_ID,
        text: { type: "plain_text", text: "승인" },
        style: "primary",
        value: input.runId,
      },
      {
        type: "button",
        action_id: REJECT_ACTION_ID,
        text: { type: "plain_text", text: "거절" },
        style: "danger",
        value: input.runId,
      },
    ],
  });

  return { text: `승인 요청: ${title}`, blocks };
}

const DECISION_LABELS = { approved: "승인됨", rejected: "거절됨" } as const;

/** Slack 사용자 ID 모양이면 멘션, 아니면 글자로 */
function userMention(userId: string): string {
  return /^[UW][A-Z0-9]+$/.test(userId) ? `<@${userId}>` : plain(userId, 40);
}

/** 처리 후 원래 메시지: 버튼 블록을 "승인됨/거절됨 by 사용자"로 바꾼다. 나머지 블록은 그대로 */
export function decidedMessage(
  originalBlocks: readonly SlackBlock[],
  decision: keyof typeof DECISION_LABELS,
  userId: string,
): ApprovalMessage {
  const label = `${DECISION_LABELS[decision]} by ${userMention(userId)}`;
  const kept = originalBlocks.filter((block) => block.type !== "actions");
  return { text: label, blocks: [...kept, { type: "context", elements: [{ type: "mrkdwn", text: label }] }] };
}
