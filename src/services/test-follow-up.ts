import type { RootCause, RootCauseTrigger } from "./root-cause-analyzer.js";

// 테스트 실패 후속 처리 결과 (spec 5절 실패 시 원인 분류)와 승인 메시지(U9)에 보일 표시.
// 결론을 낸 시도 기록 1줄의 detail.followUp에 그대로 저장한다. U9는 findTestFollowUp으로 읽는다.

export const FOLLOW_UP_MARKS = {
  flakySuspected: "불안정 테스트 의심",
  timedOut: "테스트 시간 초과",
  recommendReject: "원인 분석: 거절 권고",
  reanalysisLimit: "재분석 상한",
  dailyLimit: "일일 호출 상한으로 원인 분석 생략",
} as const;

export type RootCauseSkipReason = "reanalysis_limit" | "daily_limit";

export type TestFollowUp =
  /** 실패 → 실패한 파일만 재실행 → 통과 (detail은 test_rerun 줄) */
  | { kind: "flaky_suspected"; marks: string[] }
  /** 원인 분석 1회 완료 → 거절 권고 (detail은 root_cause 줄) */
  | { kind: "root_cause"; trigger: RootCauseTrigger; rootCause: RootCause; recommendReject: true; marks: string[] }
  /** 원인 분석을 하지 않음: 재분석 상한 또는 하루 호출 상한 (detail은 rule_classify 줄, stage: root_cause) */
  | { kind: "root_cause_skipped"; trigger: RootCauseTrigger; skipReason: RootCauseSkipReason; marks: string[] };

function timeoutMarks(trigger: RootCauseTrigger): string[] {
  return trigger === "timed_out" ? [FOLLOW_UP_MARKS.timedOut] : [];
}

export function flakyFollowUp(): TestFollowUp {
  return { kind: "flaky_suspected", marks: [FOLLOW_UP_MARKS.flakySuspected] };
}

export function rootCauseFollowUp(trigger: RootCauseTrigger, rootCause: RootCause): TestFollowUp {
  return {
    kind: "root_cause",
    trigger,
    rootCause,
    recommendReject: true,
    marks: [...timeoutMarks(trigger), FOLLOW_UP_MARKS.recommendReject],
  };
}

export function rootCauseSkippedFollowUp(trigger: RootCauseTrigger, skipReason: RootCauseSkipReason): TestFollowUp {
  const mark = skipReason === "reanalysis_limit" ? FOLLOW_UP_MARKS.reanalysisLimit : FOLLOW_UP_MARKS.dailyLimit;
  return { kind: "root_cause_skipped", trigger, skipReason, marks: [...timeoutMarks(trigger), mark] };
}
