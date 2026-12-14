import type { PullRequestRef } from "../github.js";

// 고성능 분석 (spec 4절). 지금은 인터페이스와 빈 결과를 돌려주는 임시 구현만 둔다. 실제 구현(고성능 모델 호출)은 U7.

export interface DeepAnalysisInput {
  runId: string;
  ref: PullRequestRef;
  changedFiles: readonly string[];
  diff: string;
}

/** spec 4절 출력 { riskLevel, summary, impactedFiles[], reviewPoints[] }. riskLevel null = 분석하지 않음(임시 구현) */
export interface DeepAnalysis {
  riskLevel: "low" | "medium" | "high" | null;
  summary: string;
  impactedFiles: string[];
  reviewPoints: string[];
}

export interface DeepAnalyzer {
  analyze(input: DeepAnalysisInput): Promise<DeepAnalysis>;
}

/** 임시 구현 (U7 전까지): LLM을 부르지 않고 빈 결과. 시도 기록도 남기지 않는다(호출이 없으므로) */
export class PendingDeepAnalyzer implements DeepAnalyzer {
  readonly calls: DeepAnalysisInput[] = [];

  analyze(input: DeepAnalysisInput): Promise<DeepAnalysis> {
    this.calls.push(input);
    return Promise.resolve({ riskLevel: null, summary: "", impactedFiles: [], reviewPoints: [] });
  }
}
