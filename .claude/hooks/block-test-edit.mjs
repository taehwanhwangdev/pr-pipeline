#!/usr/bin/env node
// PreToolUse(Edit|Write|MultiEdit|NotebookEdit): git에 이미 있는 *.test.ts 수정을 막는다.
// 새 테스트 파일 추가는 허용한다.
import { execFileSync } from "node:child_process";
import path from "node:path";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const { tool_input: toolInput = {}, cwd } = JSON.parse(input);
const target = toolInput.file_path ?? toolInput.notebook_path;
if (!target || !/\.test\.ts$/.test(target)) process.exit(0);

const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" }).trim();
const rel = path.relative(root, path.resolve(cwd ?? root, target));

const tracked =
  execFileSync("git", ["ls-files", "--", rel], { cwd: root, encoding: "utf8" }).trim() !== "";

if (tracked) {
  console.error(
    `차단: ${rel} 은(는) 이미 커밋된 테스트 파일이라 수정할 수 없습니다 (CLAUDE.md 규칙 2). ` +
      "구현을 고치거나 새 테스트 파일을 추가하세요. 테스트 자체가 틀렸다고 판단되면 수정하지 말고 사용자에게 제안하세요.",
  );
  process.exit(2);
}
