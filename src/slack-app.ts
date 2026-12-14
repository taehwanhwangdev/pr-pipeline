import { App, LogLevel, type BlockAction, type ButtonAction } from "@slack/bolt";
import type { ApprovalNotifier, SentApprovalRequest } from "./approval-notifier.js";
import type { SlackConfig } from "./config.js";
import {
  APPROVE_ACTION_ID,
  REJECT_ACTION_ID,
  decidedMessage,
  type ApprovalMessage,
  type SlackBlock,
} from "./services/approval-message.js";
import {
  describeDecideResult,
  type ApprovalActor,
  type DecideApprovalResult,
} from "./services/approval-service.js";
import type { ApprovalDecision } from "./services/run-status-service.js";

// 실제 Slack (spec 6절): Socket Mode(공개 주소 불필요, 앱 전용 토큰). PIPELINE_MODE=real일 때만 쓴다.
// 토큰 값은 로그·출력에 쓰지 않는다. Bolt 로그 수준은 WARN.

export function createSlackApp(config: Pick<SlackConfig, "appToken" | "botToken">): App {
  return new App({ token: config.botToken, appToken: config.appToken, socketMode: true, logLevel: LogLevel.WARN });
}

/** 승인 요청을 채널에 보낸다. 링크 미리보기는 끈다(LLM 문장 속 주소를 펼치지 않음) */
export class SlackApprovalNotifier implements ApprovalNotifier {
  constructor(
    private readonly app: App,
    private readonly channelId: string,
  ) {}

  async sendApprovalRequest(_runId: string, message: ApprovalMessage): Promise<SentApprovalRequest> {
    const res = await this.app.client.chat.postMessage({
      channel: this.channelId,
      text: message.text,
      blocks: message.blocks,
      unfurl_links: false,
      unfurl_media: false,
    });
    if (res.ts === undefined) throw new Error("Slack chat.postMessage: ts 없음");
    return { channel: res.channel ?? this.channelId, ts: res.ts };
  }
}

/** 버튼 한 번 누름 (Slack 요청에서 뽑은 값만) */
export interface ButtonClick {
  /** 버튼 값 = 작업 ID */
  runId: string;
  userId: string;
  decision: ApprovalDecision;
  /** 원래 메시지 블록 (처리 후 버튼만 바꿔 끼운다) */
  originalBlocks: SlackBlock[];
}

export interface ButtonResponder {
  /** 누른 사람에게만 보이는 응답 */
  ephemeral(text: string): Promise<void>;
  /** 원래 메시지를 바꾼다 */
  replaceOriginal(message: ApprovalMessage): Promise<void>;
}

export type DecideFn = (request: {
  runId: string;
  decision: ApprovalDecision;
  actor: ApprovalActor;
}) => Promise<DecideApprovalResult>;

/**
 * 버튼 처리: 결정(허용 사용자 확인 → 전이) → 반영됐으면 원래 메시지의 버튼을 "승인됨/거절됨 by 사용자"로,
 * 아니면(비허용 사용자·무효·이미 처리됨) 누른 사람에게만 보이는 응답.
 */
export async function handleApprovalButton(
  decide: DecideFn,
  click: ButtonClick,
  responder: ButtonResponder,
): Promise<DecideApprovalResult> {
  const result = await decide({
    runId: click.runId,
    decision: click.decision,
    actor: { kind: "slack", userId: click.userId },
  });
  if (result.outcome === "decided") {
    await responder.replaceOriginal(decidedMessage(click.originalBlocks, result.decision, click.userId));
  } else {
    await responder.ephemeral(describeDecideResult(click.runId, result));
  }
  return result;
}

const BUTTON_DECISIONS: readonly (readonly [string, ApprovalDecision])[] = [
  [APPROVE_ACTION_ID, "approved"],
  [REJECT_ACTION_ID, "rejected"],
];

/** [승인] [거절] 버튼 처리기를 등록한다. 3초 안에 ack하고, 처리는 그 뒤에 한다 */
export function registerApprovalButtons(
  app: App,
  decide: DecideFn,
  log: (message: string, error?: unknown) => void,
): void {
  for (const [actionId, decision] of BUTTON_DECISIONS) {
    app.action<BlockAction<ButtonAction>>(actionId, async ({ ack, body, action, respond }) => {
      await ack();
      const click: ButtonClick = {
        runId: action.value ?? "",
        userId: body.user.id,
        decision,
        originalBlocks: (body.message?.blocks ?? []) as SlackBlock[],
      };
      try {
        await handleApprovalButton(decide, click, {
          ephemeral: async (text) => {
            await respond({ response_type: "ephemeral", replace_original: false, text });
          },
          replaceOriginal: async (message) => {
            await respond({ replace_original: true, text: message.text, blocks: message.blocks });
          },
        });
      } catch (err) {
        log(`Slack 버튼 처리 실패 (run ${click.runId})`, err);
        await respond({ response_type: "ephemeral", replace_original: false, text: "처리 중 오류가 났습니다" }).catch(
          () => undefined,
        );
      }
    });
  }
}
