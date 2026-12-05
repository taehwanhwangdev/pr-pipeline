import type { AddressInfo } from "node:net";
import type { Express } from "express";

export interface TestServer {
  url: string;
  close: () => Promise<void>;
}

/** 빈 포트로 앱을 띄운다. 테스트는 실제 HTTP(fetch)로 요청한다. */
export function startServer(app: Express): Promise<TestServer> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", (err?: Error) => {
      if (err) {
        reject(err);
        return;
      }
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${String(port)}`,
        close: () =>
          new Promise((done, fail) => {
            server.closeAllConnections();
            server.close((closeErr) => {
              if (closeErr) fail(closeErr);
              else done();
            });
          }),
      });
    });
  });
}
