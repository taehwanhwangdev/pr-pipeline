import type { ApprovalMessage } from "./services/approval-message.js";

// 승인 요청 알림 (spec 6절). 인터페이스 + 가짜 구현. 실제 구현(Slack)은 slack-app.ts.
// 가짜가 기본값이고, 실제 Slack은 PIPELINE_MODE=real일 때만 쓴다(spec 7절). 가짜 모드는 터미널에서 승인한다.

export interface SentApprovalRequest {
  channel: string;
  /** Slack 메시지 ts (가짜는 일련번호) */
  ts: string;
}

export interface ApprovalNotifier {
  /** 승인 요청 메시지 1개 전송. 실패하면 던진다 */
  sendApprovalRequest(runId: string, message: ApprovalMessage): Promise<SentApprovalRequest>;
}

/**
 * 가짜 알림: 보낸 메시지를 기록하고 터미널 승인 명령을 안내한다.
 * failWith()로 전송을 실패시킬 수 있다.
 */
export class FakeApprovalNotifier implements ApprovalNotifier {
  readonly sent: { runId: string; message: ApprovalMessage }[] = [];
  private failure: Error | null = null;

  constructor(private readonly log: (message: string) => void = () => undefined) {}

  failWith(error: Error = new Error("fake slack: send failed")): void {
    this.failure = error;
  }

  sendApprovalRequest(runId: string, message: ApprovalMessage): Promise<SentApprovalRequest> {
    if (this.failure !== null) return Promise.reject(this.failure);
    this.sent.push({ runId, message });
    this.log(`[가짜 Slack] ${message.text} → npm run approve -- ${runId} / npm run reject -- ${runId}`);
    return Promise.resolve({ channel: "fake", ts: String(this.sent.length) });
  }
}
