// 분류 단계 (spec 4절). 실제 구현(규칙 + 경량 LLM)은 U6에서 추가한다.

/**
 * - docs_only: 규칙상 문서·lock 파일만 변경 → 분석·테스트 생략, 승인 대기
 * - deep_analysis_needed: 고성능 분석 필요
 * - deep_analysis_not_needed: 고성능 분석 불필요 → 바로 테스트
 */
export type Classification = "docs_only" | "deep_analysis_needed" | "deep_analysis_not_needed";

export interface Classifier {
  classify(runId: string): Promise<Classification>;
}

/** 가짜 분류: 항상 "고성능 분석 불필요" */
export class FakeClassifier implements Classifier {
  readonly calls: string[] = [];

  classify(runId: string): Promise<Classification> {
    this.calls.push(runId);
    return Promise.resolve("deep_analysis_not_needed");
  }
}
