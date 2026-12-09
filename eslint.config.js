import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  // test/fixtures/sample-repo: 따로 실행하는 샘플 저장소(.ts 확장자 import). 루트 tsconfig 밖이다
  { ignores: ["dist/", "node_modules/", "coverage/", "test/fixtures/sample-repo/"] },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ["**/*.js", "**/*.mjs"],
    extends: [tseslint.configs.disableTypeChecked],
    // 훅·스크립트는 Node에서 바로 실행되는 JS
    languageOptions: { globals: { process: "readonly", console: "readonly" } },
  },
);
