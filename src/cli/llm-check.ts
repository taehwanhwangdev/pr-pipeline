import { loadOpenAiConfig } from "../config.js";
import { LlmError } from "../llm.js";
import { OpenAiLlmClient } from "../llm-openai.js";
import { buildDeepAnalysisRequest, filterImpactedFiles, parseDeepAnalysis } from "../services/deep-analyzer.js";
import { buildLightClassificationRequest, parseLightClassification } from "../services/light-classifier.js";

// npm run llm:check            경량 모델
// npm run llm:check -- --deep  고성능 모델
// 실제 모델을 손으로 확인하는 명령: 작은 샘플 diff를 1번 보내 결과 JSON과 토큰 사용량·시간을 출력한다.
// PIPELINE_MODE와 상관없이 실제 API를 쓴다(OPENAI_API_KEY 필요). 재시도하지 않는다. 키 값은 출력하지 않는다.

const SAMPLE_FILES = ["src/math.ts"];
const SAMPLE_DIFF = `diff --git a/src/math.ts b/src/math.ts
--- a/src/math.ts
+++ b/src/math.ts
@@ -1,3 +1,3 @@
 export function clamp(value: number, min: number, max: number): number {
-  return Math.min(Math.max(value, min), max);
+  return Math.max(Math.min(value, max), min);
 }
`;

/** 고성능 분석에 함께 보내는 경량 모델 판단 이유(샘플) */
const SAMPLE_LIGHT_REASON = "clamp의 min·max 적용 순서가 바뀌어 min > max일 때 결과가 달라질 수 있음";

const deep = process.argv.slice(2).includes("--deep");
const config = loadOpenAiConfig();
const model = deep ? config.deepModel : config.lightModel;
const llm = new OpenAiLlmClient({ apiKey: config.apiKey, model, timeoutMs: config.timeoutMs });
console.log(`check: ${deep ? "deep (고성능)" : "light (경량)"}`);

let exitCode = 0;
const startedAt = performance.now();
try {
  const request = deep
    ? buildDeepAnalysisRequest(SAMPLE_FILES, SAMPLE_DIFF, SAMPLE_LIGHT_REASON)
    : buildLightClassificationRequest(SAMPLE_FILES, SAMPLE_DIFF);
  const response = await llm.complete(request);
  const elapsedMs = Math.round(performance.now() - startedAt);
  console.log(`model: ${response.model}`);
  console.log(`tokens: input ${String(response.inputTokens)} / output ${String(response.outputTokens)}`);
  console.log(`elapsed: ${String(elapsedMs)}ms`);
  console.log(`raw: ${response.text}`);
  if (deep) {
    const raw = parseDeepAnalysis(response.text);
    const filtered = filterImpactedFiles(raw.impactedFiles);
    console.log(`result: ${JSON.stringify({ ...raw, impactedFiles: filtered.kept }, null, 2)}`);
    if (filtered.rejected.length > 0) console.log(`rejected impactedFiles: ${JSON.stringify(filtered.rejected)}`);
  } else {
    console.log(`result: ${JSON.stringify(parseLightClassification(response.text))}`);
  }
} catch (err) {
  // LlmError 메시지는 키를 가린 상태다. 스택·원본 객체는 출력하지 않는다
  if (err instanceof LlmError) {
    console.error(`확인 실패 (${err.kind}${err.status !== null ? `, HTTP ${String(err.status)}` : ""}): ${err.message}`);
  } else {
    console.error(`확인 실패: ${err instanceof Error ? err.message : String(err)}`);
  }
  exitCode = 1;
}
process.exit(exitCode);
