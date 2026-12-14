import { spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { loadQueueClientConfig } from "../config.js";
import { createPool } from "../db.js";
import { listAttemptsAfter, listRunsForRepo, type DemoAttemptRow, type DemoRunRow } from "../repositories/demo-repository.js";

// npm run demo: 가짜 모드 데모 (키 없이). 순서:
// docker compose(PostgreSQL·Redis) 확인 → 마이그레이션 → 서버·워커 시작 → 서명한 가짜 웹훅 3개(정상·문서만·테스트 실패)
// → 각 작업의 상태 변화를 시간 순서로 출력 → 정상 PR은 승인 대기에서 터미널 승인(npm run approve와 같은 명령)까지
// → 요약 표 → 종료. 띄운 프로세스는 끝날 때·오류 때·Ctrl+C 때 모두 정리한다.
// 웹훅 비밀 값은 실행할 때마다 랜덤으로 만들어 이 명령이 띄운 서버와 이 명령의 전송에만 쓴다(화면·파일에 쓰지 않음).
// 개발 DB(DATABASE_URL)에 실행마다 새 저장소 이름(demo/sample-xxxxxxxx)으로 기록한다.

// dist/cli/와 src/cli/ 둘 다 두 단계 위가 저장소 루트다
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const DIST = path.join(ROOT, "dist");
const PR_FIXTURE = path.join(ROOT, "test/fixtures/pull_request.opened.json");

const DEMO_LOGIN = "demo-user";
const STARTUP_LIMIT_MS = 20_000;
/** 웹훅 3개가 끝 상태(정상 PR은 승인됨)에 닿기까지의 상한. 샘플 저장소 테스트 실행 몇 번보다 넉넉하게 */
const PIPELINE_LIMIT_MS = 60_000;
const POLL_INTERVAL_MS = 100;
const WEBHOOK_RESPONSE_LIMIT_MS = 10_000;
const STOP_LIMIT_MS = 5_000;

interface Scenario {
  label: string;
  prNumber: number;
  headSha: string;
  changedFiles: string[];
  /** 데모가 끝났다고 볼 상태 */
  expected: string;
}

const SCENARIOS: readonly Scenario[] = [
  { label: "정상", prNumber: 1, headSha: "1".repeat(40), changedFiles: ["src/math.ts"], expected: "approved" },
  { label: "문서만", prNumber: 2, headSha: "2".repeat(40), changedFiles: ["README.md"], expected: "awaiting_approval" },
  {
    label: "테스트 실패",
    prNumber: 3,
    headSha: "3".repeat(40),
    changedFiles: ["src/discount.ts"],
    expected: "awaiting_approval",
  },
];

const STATUS_LABELS: Readonly<Record<string, string>> = {
  queued: "대기",
  classifying: "분류 중",
  analyzing: "고성능 분석 중",
  testing: "테스트 중",
  awaiting_approval: "승인 대기",
  approved: "승인됨",
  rejected: "거절됨",
  failed: "실패",
  superseded: "밀려남",
};
const SETTLED = new Set(["approved", "rejected", "failed", "superseded"]);

const ATTEMPT_LABELS: Readonly<Record<string, string>> = {
  rule_classify: "규칙 판단",
  light_classify: "경량 분류(가짜 LLM)",
  deep_analyze: "고성능 분석(가짜 LLM)",
  test_run: "테스트 실행",
  test_rerun: "실패한 테스트 재실행",
  root_cause: "원인 분석(가짜 LLM)",
  slack: "승인 요청(가짜 Slack)",
  commit_status: "커밋 상태(가짜 GitHub)",
};
const LLM_KINDS = new Set(["light_classify", "deep_analyze", "root_cause"]);

// ── 띄운 프로세스 관리 ─────────────────────────────────────────

interface Child {
  name: string;
  proc: ChildProcess;
  exited: Promise<number | null>;
  logFile: string;
  /** 출력 마지막 줄들 (오류 때 보여 준다) */
  tail: string[];
  /** 출력에 이 문자열이 나올 때까지 기다린다 */
  waitFor: (text: string) => Promise<void>;
}

const children: Child[] = [];

function startChild(name: string, script: string, args: string[], env: NodeJS.ProcessEnv, logDir: string): Child {
  const logFile = path.join(logDir, `${name}.log`);
  const log = createWriteStream(logFile);
  const proc = spawn(process.execPath, [path.join(DIST, script), ...args], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  const tail: string[] = [];
  const watchers: { text: string; resolve: () => void }[] = [];
  let seen = "";
  const onData = (chunk: Buffer): void => {
    log.write(chunk);
    const text = chunk.toString("utf8");
    seen = (seen + text).slice(-10_000);
    tail.push(...text.split("\n").filter((line) => line.trim() !== ""));
    tail.splice(0, Math.max(0, tail.length - 20));
    for (const watcher of watchers.filter((w) => seen.includes(w.text))) {
      watchers.splice(watchers.indexOf(watcher), 1);
      watcher.resolve();
    }
  };
  proc.stdout.on("data", onData);
  proc.stderr.on("data", onData);
  const exited = new Promise<number | null>((resolve) => {
    proc.once("exit", (code) => {
      log.end();
      resolve(code);
    });
    proc.once("error", (err) => {
      tail.push(`프로세스 시작 실패: ${err.message}`);
      resolve(null);
    });
  });
  const child: Child = {
    name,
    proc,
    exited,
    logFile,
    tail,
    waitFor: (text) =>
      seen.includes(text)
        ? Promise.resolve()
        : new Promise((resolve) => {
            watchers.push({ text, resolve });
          }),
  };
  children.push(child);
  return child;
}

/** SIGTERM → 상한 안에 안 끝나면 SIGKILL */
async function stopChild(child: Child): Promise<void> {
  if (child.proc.exitCode !== null || child.proc.signalCode !== null) return;
  child.proc.kill("SIGTERM");
  const stopped = await Promise.race([child.exited.then(() => true), delay(STOP_LIMIT_MS).then(() => false)]);
  if (!stopped) {
    child.proc.kill("SIGKILL");
    await child.exited;
  }
}

let cleaning: Promise<void> | null = null;
function cleanup(): Promise<void> {
  cleaning ??= Promise.allSettled(children.map(stopChild)).then(() => undefined);
  return cleaning;
}

/** 프로세스가 먼저 끝나면 실패로 본다 */
async function untilReadyOrExit(child: Child, ready: Promise<void>, what: string): Promise<void> {
  const outcome = await Promise.race([
    ready.then(() => "ready" as const),
    child.exited.then(() => "exited" as const),
    delay(STARTUP_LIMIT_MS).then(() => "timeout" as const),
  ]);
  if (outcome === "exited") throw new DemoError(`${what}가 시작 중에 종료됨`, child);
  if (outcome === "timeout") throw new DemoError(`${what}가 ${String(STARTUP_LIMIT_MS)}ms 안에 준비되지 않음`, child);
}

/** 끝까지 실행하는 명령. 출력은 모아서 돌려준다 */
function runCommand(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const proc = spawn(command, args, { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    proc.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    proc.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    proc.once("error", (err) => {
      resolve({ code: null, output: `${output}\n${err.message}` });
    });
    proc.once("close", (code) => {
      resolve({ code, output });
    });
  });
}

class DemoError extends Error {
  constructor(
    message: string,
    readonly child?: Child,
    readonly output?: string,
  ) {
    super(message);
  }
}

// ── 준비 ─────────────────────────────────────────

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => {
        resolve(port);
      });
    });
  });
}

async function waitForHealth(url: string, child: Child): Promise<void> {
  const ready = (async () => {
    for (;;) {
      try {
        const res = await fetch(`${url}/healthz`);
        if (res.ok) return;
      } catch {
        // 아직 안 떴다
      }
      await delay(POLL_INTERVAL_MS);
    }
  })();
  await untilReadyOrExit(child, ready, "웹훅 서버");
}

// ── 웹훅 ─────────────────────────────────────────

interface PullRequestPayload {
  action: string;
  number: number;
  pull_request: {
    number: number;
    title: string;
    user: { login: string };
    head: { sha: string; repo: { full_name: string } | null };
    base: { repo: { full_name: string } };
  };
  repository: { full_name: string };
  sender: { login: string };
}

async function sendWebhook(url: string, secret: string, repo: string, scenario: Scenario): Promise<number> {
  const payload = JSON.parse(await readFile(PR_FIXTURE, "utf8")) as PullRequestPayload;
  payload.action = "opened";
  payload.number = scenario.prNumber;
  payload.pull_request.number = scenario.prNumber;
  payload.pull_request.title = `데모: ${scenario.label}`;
  payload.pull_request.user.login = DEMO_LOGIN;
  payload.pull_request.head.sha = scenario.headSha;
  payload.pull_request.head.repo = { ...payload.pull_request.base.repo, full_name: repo };
  payload.pull_request.base.repo.full_name = repo;
  payload.repository.full_name = repo;
  payload.sender.login = DEMO_LOGIN;

  const body = JSON.stringify(payload);
  const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  const res = await fetch(`${url}/webhooks/github`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": "pull_request",
      "X-GitHub-Delivery": randomUUID(),
      "X-Hub-Signature-256": signature,
    },
    body,
    // GitHub의 응답 제한(10초)과 같게: 서버가 응답하지 않으면 데모를 멈추지 않고 실패로 끝낸다
    signal: AbortSignal.timeout(WEBHOOK_RESPONSE_LIMIT_MS),
  });
  return res.status;
}

// ── 출력 ─────────────────────────────────────────

/** 터미널 표시 폭 (한글 등 전각 문자는 2칸) */
function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const wide =
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xff60);
    width += wide ? 2 : 1;
  }
  return width;
}

function pad(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - displayWidth(text)));
}

function table(header: string[], rows: string[][]): string {
  const widths = header.map((h, i) => Math.max(displayWidth(h), ...rows.map((row) => displayWidth(row[i] ?? ""))));
  const line = (cells: string[]): string => `| ${cells.map((cell, i) => pad(cell, widths[i] ?? 0)).join(" | ")} |`;
  const rule = `|${widths.map((w) => "-".repeat(w + 2)).join("|")}|`;
  return [line(header), rule, ...rows.map(line)].join("\n");
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "-";
}

function describeAttempt(attempt: DemoAttemptRow): string {
  const label = ATTEMPT_LABELS[attempt.kind] ?? attempt.kind;
  const detail = record(attempt.detail);
  const duration = attempt.durationMs === null ? "" : ` ${String(attempt.durationMs)}ms`;
  switch (attempt.kind) {
    case "rule_classify":
      return `${label}: ${attempt.result}${attempt.result === "docs_only" ? " (문서·lock만 → LLM·테스트 생략)" : ""}`;
    case "test_run": {
      const tests = Array.isArray(detail.selectedTests) ? detail.selectedTests.join(", ") : "";
      const mode = detail.mode === "all" ? "전체" : tests;
      return `${label}: ${attempt.result} (${mode})${duration}`;
    }
    case "commit_status":
      return `${label}: ${text(detail.state)} "${text(detail.description)}"`;
    case "slack":
      return `${label}: ${attempt.result}`;
    default:
      return `${label}: ${attempt.result}${attempt.errorKind === null ? "" : ` (${attempt.errorKind})`}${duration}`;
  }
}

interface TimelineEvent {
  at: Date;
  runId: string;
  text: string;
}

// ── 본 흐름 ─────────────────────────────────────────

async function main(): Promise<void> {
  const config = loadQueueClientConfig();
  const logDir = await mkdtemp(path.join(tmpdir(), "pr-pipeline-demo-"));
  const repo = `demo/sample-${randomUUID().slice(0, 8)}`;
  const secret = randomBytes(32).toString("hex");

  console.log("pr-pipeline 가짜 모드 데모 (GitHub·LLM·Slack 모두 가짜, 키 불필요)\n");

  console.log("1/6 docker compose(PostgreSQL·Redis) 확인");
  const compose = await runCommand("docker", ["compose", "up", "-d", "--wait"], process.env);
  if (compose.code !== 0) {
    throw new DemoError("docker compose up -d --wait 실패 (Docker가 실행 중인지 확인)", undefined, compose.output);
  }

  console.log("2/6 마이그레이션 적용 (개발 DB)");
  const migrate = await runCommand(
    process.execPath,
    [path.join(ROOT, "node_modules/.bin/node-pg-migrate"), "up"],
    process.env,
  );
  if (migrate.code !== 0) throw new DemoError("마이그레이션 실패", undefined, migrate.output);

  // 자식 프로세스 환경: 가짜 모드 고정. 웹훅 비밀 값은 서버에만 넘긴다
  const baseEnv: NodeJS.ProcessEnv = { ...process.env, PIPELINE_MODE: "fake" };
  delete baseEnv.GITHUB_WEBHOOK_SECRET;
  const port = await freePort();
  const url = `http://127.0.0.1:${String(port)}`;

  console.log(`3/6 웹훅 서버·워커 시작 (로그: ${logDir})`);
  const server = startChild(
    "server",
    "server.js",
    [],
    { ...baseEnv, PORT: String(port), GITHUB_WEBHOOK_SECRET: secret, ALLOWED_GITHUB_LOGINS: DEMO_LOGIN },
    logDir,
  );
  const fakeChangedFiles = Object.fromEntries(
    SCENARIOS.map((s) => [`${repo}#${String(s.prNumber)}`, s.changedFiles] as const),
  );
  const worker = startChild(
    "worker",
    "workers/main.js",
    [],
    { ...baseEnv, FAKE_GITHUB_CHANGED_FILES: JSON.stringify(fakeChangedFiles) },
    logDir,
  );
  await waitForHealth(url, server);
  await untilReadyOrExit(worker, worker.waitFor("worker started"), "워커");

  const pool = createPool(config.databaseUrl);
  try {
    console.log(`4/6 서명한 가짜 웹훅 3개 전송 (저장소 ${repo})`);
    const startedAt = Date.now();
    for (const scenario of SCENARIOS) {
      let status: number;
      try {
        status = await sendWebhook(url, secret, repo, scenario);
      } catch (err) {
        throw new DemoError(`웹훅 전송 실패: ${err instanceof Error ? err.message : String(err)}`, server);
      }
      console.log(`    PR #${String(scenario.prNumber)} ${scenario.label} (${scenario.changedFiles.join(", ")}) → HTTP ${String(status)}`);
      if (status !== 202) throw new DemoError(`웹훅 응답이 202가 아님: ${String(status)}`, server);
    }

    console.log("5/6 상태 변화 (시간 순서, 웹훅 전송 시작 기준)");
    console.log(`    DB를 ${String(POLL_INTERVAL_MS)}ms마다 읽으므로 아주 짧게 지나간 상태(분류 중 등)는 빠질 수 있다`);
    const runs = await followRuns(pool, repo, startedAt, worker, baseEnv);

    console.log("\n6/6 요약");
    const ok = await printSummary(pool, runs);
    printTryIt(runs);
    if (!ok) {
      process.exitCode = 1;
      console.error("\n기대한 최종 상태와 다른 작업이 있습니다. 로그를 확인하세요:", logDir);
    }
  } finally {
    await pool.end();
  }
}

/** 웹훅 3개의 작업을 기대 상태까지 따라가며 상태 변화·시도 기록을 출력한다. 정상 PR은 승인 대기에서 터미널 승인 */
async function followRuns(
  pool: ReturnType<typeof createPool>,
  repo: string,
  startedAt: number,
  worker: Child,
  env: NodeJS.ProcessEnv,
): Promise<Map<number, DemoRunRow>> {
  const seenStatus = new Map<string, string>();
  let lastAttemptId = "0";
  let approveStarted = false;
  const deadline = Date.now() + PIPELINE_LIMIT_MS;
  const prOf = new Map<string, Scenario>();

  for (;;) {
    const runs = await listRunsForRepo(pool, repo);
    const events: TimelineEvent[] = [];
    for (const run of runs) {
      const scenario = SCENARIOS.find((s) => s.prNumber === run.prNumber);
      if (scenario !== undefined) prOf.set(run.id, scenario);
      const previous = seenStatus.get(run.id);
      if (previous === undefined) events.push({ at: run.createdAt, runId: run.id, text: "작업 생성 → 대기" });
      if (previous !== run.status && run.status !== "queued") {
        events.push({ at: run.statusChangedAt, runId: run.id, text: `상태 → ${STATUS_LABELS[run.status] ?? run.status}` });
      }
      seenStatus.set(run.id, run.status);
    }
    const attempts = await listAttemptsAfter(
      pool,
      runs.map((r) => r.id),
      lastAttemptId,
    );
    for (const attempt of attempts) {
      events.push({ at: attempt.finishedAt ?? attempt.startedAt, runId: attempt.runId, text: `  · ${describeAttempt(attempt)}` });
      lastAttemptId = attempt.id;
    }
    events.sort((a, b) => a.at.getTime() - b.at.getTime());
    for (const event of events) {
      const scenario = prOf.get(event.runId);
      const offset = `+${String(Math.max(0, event.at.getTime() - startedAt))}ms`.padStart(8);
      const who = pad(`PR #${String(scenario?.prNumber ?? "?")} ${scenario?.label ?? ""}`, 18);
      console.log(`  ${offset}  ${who} run ${event.runId}  ${event.text}`);
    }

    const byPr = new Map(runs.map((run) => [run.prNumber, run]));
    const normal = byPr.get(1);
    if (normal?.status === "awaiting_approval" && !approveStarted) {
      approveStarted = true;
      console.log(`  ── 정상 PR 터미널 승인: npm run approve -- ${normal.id}`);
      const approve = await runCommand(process.execPath, [path.join(DIST, "cli/decide.js"), "approve", normal.id], env);
      for (const line of approve.output.split("\n").filter((l) => l.trim() !== "")) console.log(`     ${line}`);
      if (approve.code !== 0) throw new DemoError("터미널 승인 실패", undefined, approve.output);
      continue;
    }

    const done = SCENARIOS.every((s) => {
      const status = byPr.get(s.prNumber)?.status;
      return status !== undefined && (status === s.expected || SETTLED.has(status));
    });
    // 승인 요청까지 기록된 뒤에 끝낸다(승인 대기 전이 직후 커밋 상태·Slack 기록이 이어진다)
    if (done && attempts.length === 0) return byPr;
    if (worker.proc.exitCode !== null) throw new DemoError("워커가 처리 중에 종료됨", worker);
    if (Date.now() > deadline) throw new DemoError(`${String(PIPELINE_LIMIT_MS)}ms 안에 처리가 끝나지 않음`, worker);
    await delay(POLL_INTERVAL_MS);
  }
}

async function printSummary(pool: ReturnType<typeof createPool>, runs: Map<number, DemoRunRow>): Promise<boolean> {
  const all = [...runs.values()];
  const attempts = await listAttemptsAfter(
    pool,
    all.map((r) => r.id),
    "0",
  );
  let ok = true;
  const rows = SCENARIOS.map((scenario) => {
    const run = runs.get(scenario.prNumber);
    if (run === undefined) {
      ok = false;
      return [scenario.label, `#${String(scenario.prNumber)}`, "-", "작업 없음", "-", "-", "-", "-"];
    }
    if (run.status !== scenario.expected) ok = false;
    const mine = attempts.filter((a) => a.runId === run.id);
    const llmCalls = mine.filter((a) => LLM_KINDS.has(a.kind)).length;
    const testRun = mine.findLast((a) => a.kind === "test_run");
    const rerun = mine.findLast((a) => a.kind === "test_rerun");
    const rootCause = mine.some((a) => a.kind === "root_cause" && a.result === "succeeded");
    const test =
      testRun === undefined
        ? "생략"
        : testRun.result +
          (rerun === undefined ? "" : ` → 재실행 ${rerun.result}`) +
          (rootCause ? " → 원인 분석(거절 권고)" : "");
    const commit = record(mine.findLast((a) => a.kind === "commit_status")?.detail);
    const elapsed = run.statusChangedAt.getTime() - run.createdAt.getTime();
    return [
      scenario.label,
      `#${String(scenario.prNumber)}`,
      run.id,
      STATUS_LABELS[run.status] ?? run.status,
      `${String(elapsed)}ms`,
      String(llmCalls),
      test,
      typeof commit.state === "string" ? `${commit.state} (${text(commit.description)})` : "-",
    ];
  });
  console.log(
    table(["시나리오", "PR", "작업 ID", "최종 상태", "수신~최종 전이", "LLM 호출", "테스트", "마지막 커밋 상태"], rows),
  );
  return ok;
}

function printTryIt(runs: Map<number, DemoRunRow>): void {
  const docs = runs.get(2)?.id ?? "<작업 ID>";
  const failing = runs.get(3)?.id ?? "<작업 ID>";
  console.log(`
직접 해 보기 (서버·워커는 종료됨. 승인·거절은 DB만 쓰므로 바로 된다)
  npm run reject -- ${failing}     # 테스트 실패 PR 거절 → 거절됨 + 커밋 상태 failure
  npm run approve -- ${docs}    # 문서만 PR 승인 → 승인됨 + 커밋 상태 success
  npm run requeue -- <작업 ID>   # 실패 상태 작업만: 대기로 되돌려 큐 등록 (처리하려면 다른 터미널에서 npm run worker)
  npm run demo                   # 다시 실행 (매번 새 저장소 이름이라 이전 결과와 섞이지 않음)`);
}

// ── 실행 ─────────────────────────────────────────

function printFailure(err: unknown): void {
  console.error(`\n데모 실패: ${err instanceof Error ? err.message : String(err)}`);
  if (err instanceof DemoError) {
    if (err.output !== undefined) console.error(err.output.trim().split("\n").slice(-20).join("\n"));
    if (err.child !== undefined) {
      console.error(`--- ${err.child.name} 출력 마지막 부분 (전체: ${err.child.logFile}) ---`);
      console.error(err.child.tail.join("\n"));
    }
  }
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    console.error(`\n${signal}: 띄운 프로세스를 정리하고 종료`);
    void cleanup().finally(() => process.exit(130));
  });
}

try {
  await main();
} catch (err) {
  printFailure(err);
  process.exitCode = 1;
} finally {
  await cleanup();
}
// 남은 연결(fetch keep-alive 등)을 기다리지 않고 끝낸다
process.exit(process.exitCode ?? 0);
