// 작업 상태와 허용 전이 (spec 2절 "상태"·"전이" 표). pipeline_runs.status CHECK와 같은 값이다.

export const RUN_STATUSES = [
  "queued",
  "classifying",
  "analyzing",
  "testing",
  "awaiting_approval",
  "approved",
  "rejected",
  "failed",
  "superseded",
] as const;

export type RunStatus = (typeof RUN_STATUSES)[number];

export const TERMINAL_STATUSES: readonly RunStatus[] = ["approved", "rejected", "failed", "superseded"];

/** 처리 중 상태: 워커가 단계를 진행하고 있는 상태. 다시 전달되면 손을 뗀다 (spec 3절) */
export const PROCESSING_STATUSES: readonly RunStatus[] = ["classifying", "analyzing", "testing"];

/**
 * 허용 전이 목록. 키 = 현재 상태, 값 = 갈 수 있는 다음 상태.
 * 목록에 없는 전이는 SQL을 실행하기 전에 거부한다(assertAllowedTransition).
 */
export const ALLOWED_TRANSITIONS: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  // 워커가 잡음
  queued: ["classifying", "superseded"],
  // 문서·lock 파일만 → 승인 대기 / 고성능 분석 불필요 → 테스트 / 필요 → 고성능 분석 / 재시도 상한·시간 초과 → 실패
  classifying: ["awaiting_approval", "testing", "analyzing", "failed", "superseded"],
  // 첫 분석 완료 → 테스트 / 원인 분석 완료 → 승인 대기
  analyzing: ["testing", "awaiting_approval", "failed", "superseded"],
  // 통과 → 승인 대기 / 재실행에서도 실패 → 고성능 분석(재분석)
  testing: ["awaiting_approval", "analyzing", "failed", "superseded"],
  // 허용 사용자가 Slack에서 누름. 승인 대기에는 만료가 없다
  awaiting_approval: ["approved", "rejected", "superseded"],
  approved: [],
  rejected: [],
  // 수동 재처리 CLI만
  failed: ["queued"],
  superseded: [],
};

export function isAllowedTransition(from: RunStatus, to: RunStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export class DisallowedTransitionError extends Error {
  constructor(
    readonly from: RunStatus,
    readonly to: RunStatus,
  ) {
    super(`허용되지 않은 상태 전이: ${from} → ${to}`);
    this.name = "DisallowedTransitionError";
  }
}

/** 목록에 없는 전이면 DisallowedTransitionError. 프로그램 오류이므로 false가 아니라 예외로 알린다. */
export function assertAllowedTransition(from: RunStatus, to: RunStatus): void {
  if (!isAllowedTransition(from, to)) throw new DisallowedTransitionError(from, to);
}

