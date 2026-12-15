import {
  loadGithubConfig,
  loadOpenAiConfig,
  loadPipelineMode,
  loadSlackConfig,
  missingEnv,
  parseAllowedLogins,
  REAL_MODE_REQUIRED_ENV,
} from "../config.js";
import {
  checkGithubRepo,
  checkOpenAiModels,
  checkOwnerAllowed,
  checkSlackAuth,
  formatResult,
  type CheckResult,
} from "../preflight.js";

// npm run preflight -- <owner/repo>
// 실제 모드(PIPELINE_MODE=real)로 켜기 전 사전 점검. 항목마다 성공/실패만 출력한다.
// 환경 변수는 이름과 있음/없음만, 외부 API는 읽기 전용 호출 1번씩. 토큰·키·URL 값은 출력하지 않는다.

const CHECK_TIMEOUT_MS = 10_000;
const options = { timeoutMs: CHECK_TIMEOUT_MS };
const sampleRepo = process.argv[2];
const results: CheckResult[] = [];

function report(result: CheckResult): void {
  results.push(result);
  console.log(formatResult(result));
}

function skipped(name: string, reason: string): CheckResult {
  return { name, ok: false, detail: `건너뜀: ${reason}` };
}

let mode: string;
try {
  mode = loadPipelineMode();
} catch {
  mode = "형식 오류";
}
report(mode === "real" ? { name: "PIPELINE_MODE=real", ok: true } : { name: "PIPELINE_MODE=real", ok: false, detail: `현재 ${mode}` });

const missing = new Set(missingEnv(REAL_MODE_REQUIRED_ENV));
for (const name of REAL_MODE_REQUIRED_ENV) {
  report(missing.has(name) ? { name: `환경 변수 ${name}`, ok: false, detail: "없음" } : { name: `환경 변수 ${name}`, ok: true });
}

if (missing.has("GITHUB_TOKEN")) {
  report(skipped("GitHub 샘플 저장소 조회", "GITHUB_TOKEN 없음"));
} else if (sampleRepo === undefined) {
  report(skipped("GitHub 샘플 저장소 조회", "사용법 npm run preflight -- <owner/repo>"));
} else {
  report(await checkGithubRepo(loadGithubConfig().token, sampleRepo, options));
}

const ownerCheckName = "ALLOWED_GITHUB_LOGINS에 저장소 소유자";
if (missing.has("ALLOWED_GITHUB_LOGINS")) {
  report(skipped(ownerCheckName, "ALLOWED_GITHUB_LOGINS 없음"));
} else if (sampleRepo === undefined) {
  report(skipped(ownerCheckName, "사용법 npm run preflight -- <owner/repo>"));
} else {
  // 값은 출력하지 않는다: 결과는 포함됨/안 됨만
  report(checkOwnerAllowed(sampleRepo, parseAllowedLogins(process.env.ALLOWED_GITHUB_LOGINS ?? "")));
}

if (missing.has("OPENAI_API_KEY")) {
  report(skipped("OpenAI 모델 목록 조회", "OPENAI_API_KEY 없음"));
} else {
  const openai = loadOpenAiConfig();
  report(await checkOpenAiModels(openai.apiKey, [openai.lightModel, openai.deepModel], options));
}

const slackNeeds = ["SLACK_APP_TOKEN", "SLACK_BOT_TOKEN", "SLACK_APPROVAL_CHANNEL_ID"];
const slackMissing = slackNeeds.filter((name) => missing.has(name));
if (slackMissing.length > 0) {
  report(skipped("Slack auth.test", `${slackMissing.join(", ")} 없음`));
} else {
  report(await checkSlackAuth(loadSlackConfig().botToken, options));
}

const failed = results.filter((result) => !result.ok).length;
console.log(failed === 0 ? "사전 점검 통과" : `사전 점검 실패 ${String(failed)}건`);
process.exit(failed === 0 ? 0 : 1);
