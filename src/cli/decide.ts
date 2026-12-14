import { userInfo } from "node:os";
import { loadApprovalCliConfig } from "../config.js";
import { createPool } from "../db.js";
import { FakeGithubClient, type GithubClient } from "../github.js";
import { HttpGithubClient } from "../github-http.js";
import { decideApproval, describeDecideResult } from "../services/approval-service.js";
import type { ApprovalDecision } from "../services/run-status-service.js";

// 터미널 승인 (spec 6절): npm run approve -- <작업 ID> / npm run reject -- <작업 ID>
// Slack 버튼과 같은 전이 경로(decideApproval)·결과 메시지. 가짜·실제 모드 모두 쓸 수 있다.
// 커밋 상태는 실제 모드면 GitHub에, 가짜 모드면 가짜 GitHub에 표시한다(시도 기록에 남음).
// 종료 코드: 0 = 반영됨 / 1 = 승인 대기가 아님·없는 작업·입력 오류

const DECISIONS: Readonly<Record<string, ApprovalDecision>> = { approve: "approved", reject: "rejected" };

const [command, runId] = process.argv.slice(2);
const decision = command === undefined ? undefined : DECISIONS[command];
if (decision === undefined || runId === undefined || !/^\d+$/.test(runId)) {
  console.error("사용법: npm run approve -- <작업 ID(숫자)> / npm run reject -- <작업 ID(숫자)>");
  process.exit(1);
}

const config = loadApprovalCliConfig();
const pool = createPool(config.databaseUrl);
const github: GithubClient =
  config.github === null
    ? new FakeGithubClient()
    : new HttpGithubClient({ token: config.github.token, tarballLimits: config.github.tarballLimits });
const log = (message: string, error?: unknown): void => {
  if (error === undefined) console.log(message);
  else console.error(message, error instanceof Error ? error.message : error);
};

let exitCode = 1;
try {
  const result = await decideApproval(
    { pool, github, log, allowedSlackUserIds: new Set() },
    { runId, decision, actor: { kind: "terminal", name: userInfo().username } },
  );
  const text = describeDecideResult(runId, result);
  if (result.outcome === "decided") {
    console.log(text);
    if (!result.commitStatusShown) console.warn("커밋 상태 표시는 실패했습니다(상태는 반영됨, 시도 기록 참고)");
    exitCode = 0;
  } else {
    console.error(text);
  }
} catch (err) {
  console.error(`run ${runId}: 처리 실패`, err instanceof Error ? err.message : err);
} finally {
  await pool.end();
}
process.exit(exitCode);
