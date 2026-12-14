import express, { type Express } from "express";
import type pg from "pg";
import type { Config } from "./config.js";
import type { RunQueue } from "./queue.js";
import { createWebhookRouter } from "./routes/webhooks.js";
import { receiveWebhook } from "./services/webhook-service.js";

export interface AppDeps {
  /** enqueueTimeoutMs는 생략 가능(기본 DEFAULT_ENQUEUE_TIMEOUT_MS) */
  config: Pick<Config, "webhookSecret" | "webhookBodyLimit" | "allowedGithubLogins"> &
    Partial<Pick<Config, "enqueueTimeoutMs">>;
  pool: pg.Pool;
  queue: RunQueue;
  log?: (message: string, error: unknown) => void;
}

const defaultLog = (message: string, error: unknown): void => {
  console.error(message, error);
};

// 라우터는 routes/에 두고 여기서 연결한다.
// 전역 JSON 파서는 두지 않는다: 웹훅 라우트는 원본 본문이 필요하다.
export function createApp(deps: AppDeps): Express {
  const log = deps.log ?? defaultLog;
  const app = express();
  app.get("/healthz", (_req, res) => {
    res.json({ ok: true });
  });
  app.use(
    createWebhookRouter({
      secret: deps.config.webhookSecret,
      bodyLimit: deps.config.webhookBodyLimit,
      log,
      receive: (input) =>
        receiveWebhook(
          {
            pool: deps.pool,
            queue: deps.queue,
            allowedLogins: deps.config.allowedGithubLogins,
            log,
            ...(deps.config.enqueueTimeoutMs === undefined ? {} : { enqueueTimeoutMs: deps.config.enqueueTimeoutMs }),
          },
          input,
        ),
    }),
  );
  return app;
}
