import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    // 샘플 저장소의 테스트는 node --test로 하위 프로세스에서 실행하는 대상이다 (vitest가 직접 돌리지 않음)
    exclude: [...configDefaults.exclude, "test/fixtures/**"],
    environment: "node",
    // 테스트 DB 준비 (docker compose up -d 필요)
    globalSetup: ["test/global-setup.ts"],
  },
});
