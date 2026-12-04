import express, { type Express } from "express";

// 라우터는 routes/에 두고 여기서 연결한다.
export function createApp(): Express {
  const app = express();
  app.get("/healthz", (_req, res) => {
    res.json({ ok: true });
  });
  return app;
}
