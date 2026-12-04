#!/usr/bin/env node
// PreToolUse(Bash): git commit 직전에 비밀 값 검사를 돌리고, --no-verify 우회를 막는다.
import { spawnSync } from "node:child_process";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const { tool_input: toolInput = {}, cwd } = JSON.parse(input);
const command = toolInput.command ?? "";
if (!/\bgit\b[^|;&]*\bcommit\b/.test(command)) process.exit(0);

if (/--no-verify|(^|\s)-n(\s|$)/.test(command)) {
  console.error("차단: --no-verify로 커밋 훅을 우회할 수 없습니다.");
  process.exit(2);
}

const r = spawnSync("node", ["scripts/check-secrets.mjs"], { cwd, encoding: "utf8" });
if (r.status !== 0) {
  console.error(r.stderr || r.stdout);
  process.exit(2);
}
