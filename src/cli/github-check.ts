import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadGithubConfig } from "../config.js";
import { HttpGithubClient } from "../github-http.js";

// npm run github:check -- <owner/repo> <PR 번호>
// 실제 GitHub API를 손으로 확인하는 명령: head SHA, diff 바이트 수, 받은 소스의 파일 목록을 출력한다.
// PIPELINE_MODE와 상관없이 실제 API를 쓴다(GITHUB_TOKEN 필요). 토큰 값은 출력하지 않는다.

const [repo, prArg] = process.argv.slice(2);
const prNumber = Number(prArg);
if (repo === undefined || !Number.isInteger(prNumber) || prNumber <= 0) {
  console.error("사용법: npm run github:check -- <owner/repo> <PR 번호>");
  process.exit(1);
}

const config = loadGithubConfig();
const github = new HttpGithubClient({ token: config.token, tarballLimits: config.tarballLimits });
const destDir = await mkdtemp(path.join(tmpdir(), "pr-pipeline-check-"));

let exitCode = 0;
try {
  const headSha = await github.getPullRequestHead(repo, prNumber);
  console.log(`head SHA: ${headSha}`);

  const diff = await github.getPullRequestDiff(repo, prNumber);
  console.log(`diff: ${String(Buffer.byteLength(diff, "utf8"))} bytes`);

  await github.downloadSource(repo, headSha, destDir);
  const files = (await readdir(destDir, { recursive: true, withFileTypes: true }))
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.relative(destDir, path.join(entry.parentPath, entry.name)))
    .sort();
  console.log(`받은 파일 ${String(files.length)}개:`);
  for (const file of files) console.log(`  ${file}`);
} catch (err) {
  // GithubApiError 메시지는 토큰을 가린 상태다. 스택·원본 객체는 출력하지 않는다
  console.error(`확인 실패: ${err instanceof Error ? err.message : String(err)}`);
  exitCode = 1;
} finally {
  await rm(destDir, { recursive: true, force: true });
}
process.exit(exitCode);
