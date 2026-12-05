#!/usr/bin/env node
// 스테이징된 변경에서 비밀 값 패턴을 찾는다. 찾으면 exit 1.
// git pre-commit 훅과 Claude Code 훅이 같이 쓴다.
import { execFileSync } from "node:child_process";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" });

const PATTERNS = [
  ["GitHub 토큰", /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/],
  ["GitHub fine-grained 토큰", /\bgithub_pat_[A-Za-z0-9_]{50,}\b/],
  ["Slack 토큰", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["Slack 앱 토큰", /\bxapp-\d-[A-Za-z0-9-]{10,}/],
  ["Anthropic 키", /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ["OpenAI 계열 키", /\bsk-(proj-)?[A-Za-z0-9_-]{32,}/],
  ["AWS 액세스 키", /\b(AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["개인 키", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["Slack 웹훅 URL", /hooks\.slack\.com\/services\/[A-Za-z0-9/]+/],
  // KEY=값 형태로 비밀 이름에 값이 붙은 경우 (예: GITHUB_TOKEN=abc...)
  ["비밀 이름에 값 대입", /\b[A-Z0-9_]*(SECRET|TOKEN|API_KEY|PRIVATE_KEY|PASSWORD)[A-Z0-9_]*\s*[:=]\s*["']?[A-Za-z0-9_\-./+=]{12,}/],
];

// 오탐 줄 단위 허용: 줄 끝에 이 주석이 있으면 그 줄만 검사하지 않는다. 진짜 값에는 쓰지 않는다.
// 파일·폴더 단위 제외는 두지 않는다.
const ALLOW_COMMENT = /\/\/\s*secret-scan:\s*allow\s*$/;

const files = git("diff", "--cached", "--name-only", "--diff-filter=ACMR")
  .split("\n")
  .filter(Boolean);

const problems = [];

for (const file of files) {
  const base = file.split("/").pop() ?? file;
  if (base === ".env" || (base.startsWith(".env.") && base !== ".env.example")) {
    problems.push(`${file}: .env 파일은 커밋하지 않습니다`);
    continue;
  }
  if (file === "scripts/check-secrets.mjs") continue; // 패턴 정의 자체는 제외

  const diff = git("diff", "--cached", "-U0", "--", file);
  for (const line of diff.split("\n")) {
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    if (ALLOW_COMMENT.test(line)) continue;
    for (const [name, re] of PATTERNS) {
      if (re.test(line)) {
        problems.push(`${file}: ${name} 의심 → ${line.slice(1, 80).trim()}`);
      }
    }
  }
}

if (problems.length > 0) {
  console.error("✖ 비밀 값으로 보이는 내용이 스테이징되어 커밋을 막았습니다:");
  for (const p of problems) console.error("  - " + p);
  console.error("오탐이면 값을 .env로 옮기거나, 테스트용 가짜 값이면 그 줄 끝에 `// secret-scan: allow`를 다세요.");
  process.exit(1);
}
