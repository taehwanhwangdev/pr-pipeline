import type { BlockAction, ButtonAction } from "@slack/bolt";
import { loadSlackConfig } from "../config.js";
import { createSlackApp } from "../slack-app.js";

// npm run slack:check: 실제 Slack 연결을 손으로 확인한다 (PIPELINE_MODE와 상관없이 실제 Slack).
// Socket Mode로 연결 → 승인 채널에 테스트 메시지 1개(버튼 포함) → 버튼을 누르면 누른 사람의 사용자 ID를 출력하고 종료.
// SLACK_ALLOWED_USER_IDS에 넣을 ID를 확인하는 용도. 토큰 값은 출력하지 않는다.

const CHECK_ACTION_ID = "slack_check";
const WAIT_LIMIT_MS = 5 * 60_000;

const config = loadSlackConfig();
const app = createSlackApp(config);

let resolveClick: (userId: string) => void = () => undefined;
const clicked = new Promise<string>((resolve) => {
  resolveClick = resolve;
});

app.action<BlockAction<ButtonAction>>(CHECK_ACTION_ID, async ({ ack, body, respond }) => {
  await ack();
  await respond({ replace_original: true, text: "pr-pipeline 연결 확인 완료" }).catch(() => undefined);
  resolveClick(body.user.id);
});

let exitCode = 0;
let timer: NodeJS.Timeout | undefined;
try {
  await app.start();
  console.log("Socket Mode 연결됨");
  const res = await app.client.chat.postMessage({
    channel: config.approvalChannelId,
    text: "pr-pipeline 연결 확인",
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: "*pr-pipeline 연결 확인*: 아래 버튼을 눌러 주세요" } },
      {
        type: "actions",
        elements: [
          { type: "button", action_id: CHECK_ACTION_ID, text: { type: "plain_text", text: "확인" }, value: "check" },
        ],
      },
    ],
  });
  console.log(`테스트 메시지 전송 (채널 ${res.channel ?? config.approvalChannelId}). 버튼을 누르길 기다리는 중...`);
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`버튼 대기 시간 초과 (${String(WAIT_LIMIT_MS / 1000)}초)`));
    }, WAIT_LIMIT_MS);
  });
  const userId = await Promise.race([clicked, timeout]);
  console.log(`버튼을 누른 사용자 ID: ${userId}`);
} catch (err) {
  // Slack 오류 메시지에는 토큰이 들어가지 않는다. 원본 객체는 출력하지 않는다
  console.error(`확인 실패: ${err instanceof Error ? err.message : String(err)}`);
  exitCode = 1;
} finally {
  clearTimeout(timer);
  await app.stop().catch(() => undefined);
}
process.exit(exitCode);
