import express, { Router, type ErrorRequestHandler } from "express";
import type { ReceiveWebhookResult } from "../services/webhook-service.js";
import { InvalidPayloadError, type WebhookInput } from "../services/webhook-decision.js";
import { verifySignature } from "./signature.js";

// HTTP 입출력만: 원본 본문 받기 → 서명 검증 → JSON 파싱 → 서비스 호출 → 202.

export interface WebhookRouterOptions {
  secret: string;
  bodyLimit: string;
  receive: (input: WebhookInput) => Promise<ReceiveWebhookResult>;
  log: (message: string, error: unknown) => void;
}

export function createWebhookRouter(options: WebhookRouterOptions): Router {
  const router = Router();

  // express.raw는 이 라우트에만: 서명은 가공 전 바이트로 검증해야 한다. Content-Type과 상관없이 받는다.
  const rawBody = express.raw({ type: () => true, limit: options.bodyLimit });

  router.post("/webhooks/github", rawBody, async (req, res) => {
    const body: unknown = req.body;
    // 본문이 없으면 body-parser가 req.body를 채우지 않는다. 빈 바이트로 보고 서명 검증에서 걸러낸다.
    const raw = Buffer.isBuffer(body) ? body : Buffer.alloc(0);

    if (!verifySignature(options.secret, raw, req.get("X-Hub-Signature-256"))) {
      res.status(401).json({ error: "invalid signature" });
      return;
    }

    const event = req.get("X-GitHub-Event");
    const deliveryId = req.get("X-GitHub-Delivery");
    if (event === undefined || event === "" || deliveryId === undefined || deliveryId === "") {
      res.status(400).json({ error: "missing X-GitHub-Event or X-GitHub-Delivery" });
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(raw.toString("utf8"));
    } catch {
      res.status(400).json({ error: "invalid JSON" });
      return;
    }

    let result: ReceiveWebhookResult;
    try {
      result = await options.receive({ deliveryId, event, payload });
    } catch (err) {
      if (err instanceof InvalidPayloadError) {
        res.status(400).json({ error: err.message });
        return;
      }
      throw err;
    }
    res.status(202).json(result);
  });

  router.use(webhookErrorHandler(options.log));
  return router;
}

function webhookErrorHandler(log: WebhookRouterOptions["log"]): ErrorRequestHandler {
  return (err: unknown, _req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    // body-parser 오류: 크기 초과는 413, 그 밖의 요청 오류는 그 상태 코드(4xx) 그대로
    const status = clientErrorStatus(err);
    if (status !== null) {
      res.status(status).json({ error: status === 413 ? "payload too large" : "bad request" });
      return;
    }
    log("웹훅 처리 실패", err);
    res.status(500).json({ error: "internal error" });
  };
}

function clientErrorStatus(err: unknown): number | null {
  if (typeof err !== "object" || err === null) return null;
  if ("type" in err && err.type === "entity.too.large") return 413;
  if ("status" in err && typeof err.status === "number" && err.status >= 400 && err.status < 500) {
    return err.status;
  }
  return null;
}
