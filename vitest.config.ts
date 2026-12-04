import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    environment: "node",
    // 테스트 DB 준비 (docker compose up -d 필요)
    globalSetup: ["test/global-setup.ts"],
  },
});
