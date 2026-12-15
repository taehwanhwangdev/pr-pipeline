import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    // 샘플 저장소의 테스트는 node --test로 하위 프로세스에서 실행하는 대상이다 (vitest가 직접 돌리지 않음)
    exclude: [...configDefaults.exclude, "test/fixtures/**"],
    environment: "node",
    // 테스트 DB 준비 (docker compose up -d 필요)
    globalSetup: ["test/global-setup.ts"],
    // 테스트 파일들이 테스트 DB 하나를 같이 쓴다. 재조정 작업(reconcileOnce)은 DB 전체를 훑으므로
    // 파일을 병렬로 돌리면 다른 파일이 만든 작업을 먼저 실패 처리하는 경합이 생긴다 → 파일은 하나씩 실행
    fileParallelism: false,
  },
});
