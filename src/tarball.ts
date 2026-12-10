import { gunzipSync } from "node:zlib";
import { mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

// GitHub tarball(.tar.gz) 풀기. PR 코드는 신뢰할 수 없는 입력이므로(spec 7절) 아래를 지킨다.
// - 먼저 메모리에서 모든 항목을 읽고 검사한 뒤, 하나라도 문제가 있으면 아무것도 쓰지 않고 거부한다.
// - 절대 경로, '..' 구간, 역슬래시·NUL이 든 경로 거부
// - 심볼릭 링크: 절대 경로 대상, destDir 밖으로 나가는 대상, 다른 링크를 거쳐 가는 대상 거부.
//   링크 아래에 놓이는 항목도 거부(링크를 따라 밖에 쓰는 것을 막음). 링크는 맨 마지막에 만든다.
// - 하드 링크·장치 파일 등 일반 파일·디렉터리·심볼릭 링크가 아닌 항목 거부
// - 받은 크기(압축)와 푼 크기 상한
// GitHub tarball은 맨 위에 "<owner>-<repo>-<sha7>/" 디렉터리가 하나 있으므로 첫 구간을 떼고 푼다.

export class TarballRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TarballRejectedError";
  }
}

export interface ExtractLimits {
  /** 압축된 tarball 크기 상한(바이트) */
  maxCompressedBytes: number;
  /** 푼 tar 크기 상한(바이트). 압축 폭탄 방지 */
  maxUnpackedBytes: number;
}

type Entry =
  | { kind: "file"; path: string; data: Buffer; mode: number }
  | { kind: "dir"; path: string }
  | { kind: "symlink"; path: string; target: string };

const BLOCK = 512;

/** .tar.gz를 destDir에 푼다. 푼 항목의 상대 경로(디렉터리 제외)를 돌려준다. */
export async function extractTarGz(gz: Buffer, destDir: string, limits: ExtractLimits): Promise<string[]> {
  if (gz.length > limits.maxCompressedBytes) {
    throw new TarballRejectedError(`tarball 크기 상한 초과: ${String(gz.length)} > ${String(limits.maxCompressedBytes)}`);
  }
  let tar: Buffer;
  try {
    tar = gunzipSync(gz, { maxOutputLength: limits.maxUnpackedBytes });
  } catch (err) {
    if (err instanceof RangeError || (err as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") {
      throw new TarballRejectedError(`푼 크기 상한 초과 (> ${String(limits.maxUnpackedBytes)})`);
    }
    throw new TarballRejectedError(`gzip 해제 실패: ${(err as Error).message}`);
  }

  const entries = validate(stripTopDir(parseTar(tar)));
  await writeEntries(entries, destDir);
  return entries.filter((e) => e.kind !== "dir").map((e) => e.path);
}

/** tar를 읽는다. ustar·pax(x, g)·GNU 긴 이름(L, K)을 이해한다. 경로 검사는 하지 않는다. */
function parseTar(tar: Buffer): Entry[] {
  const entries: Entry[] = [];
  let offset = 0;
  let paxPath: string | undefined;
  let paxLinkpath: string | undefined;
  let gnuLongName: string | undefined;
  let gnuLongLink: string | undefined;

  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every((b) => b === 0)) break; // 끝 표시(0으로 찬 블록)
    verifyChecksum(header);

    const size = readOctal(header, 124, 12);
    const type = String.fromCharCode(header[156] ?? 0);
    const dataStart = offset + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new TarballRejectedError("tar 항목이 잘려 있음");
    const data = tar.subarray(dataStart, dataEnd);
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;

    if (type === "x") {
      const pax = parsePax(data);
      paxPath = pax.get("path") ?? paxPath;
      paxLinkpath = pax.get("linkpath") ?? paxLinkpath;
      continue;
    }
    if (type === "g") continue; // 전역 pax 헤더(GitHub은 커밋 SHA를 comment로 넣는다). 경로에 영향 없음
    if (type === "L") {
      gnuLongName = cString(data, 0, data.length);
      continue;
    }
    if (type === "K") {
      gnuLongLink = cString(data, 0, data.length);
      continue;
    }

    const name = cString(header, 0, 100);
    const prefix = cString(header, 345, 155);
    const entryPath = paxPath ?? gnuLongName ?? (prefix !== "" ? `${prefix}/${name}` : name);
    const linkName = paxLinkpath ?? gnuLongLink ?? cString(header, 157, 100);
    paxPath = paxLinkpath = gnuLongName = gnuLongLink = undefined;

    switch (type) {
      case "0":
      case "\0":
      case "7":
        entries.push({ kind: "file", path: entryPath, data: Buffer.from(data), mode: readOctal(header, 100, 8) });
        break;
      case "5":
        entries.push({ kind: "dir", path: entryPath });
        break;
      case "2":
        entries.push({ kind: "symlink", path: entryPath, target: linkName });
        break;
      case "1":
        throw new TarballRejectedError(`하드 링크는 허용하지 않음: ${entryPath}`);
      default:
        throw new TarballRejectedError(`허용하지 않는 항목 종류 '${type}': ${entryPath}`);
    }
  }
  return entries;
}

/** 첫 경로 구간(GitHub tarball의 최상위 디렉터리)을 뗀다. 최상위 디렉터리 자체는 버린다. */
function stripTopDir(entries: Entry[]): Entry[] {
  const out: Entry[] = [];
  for (const entry of entries) {
    assertSafePathText(entry.path);
    const segments = entry.path.split("/").filter((s) => s !== "");
    if (segments.length <= 1) {
      if (entry.kind !== "dir") throw new TarballRejectedError(`최상위 디렉터리 밖의 항목: ${entry.path}`);
      continue;
    }
    out.push({ ...entry, path: segments.slice(1).join("/") });
  }
  return out;
}

/** 경로 문자열 자체의 검사: 절대 경로·'..'·역슬래시·NUL·드라이브 문자 */
function assertSafePathText(p: string): void {
  if (p === "") throw new TarballRejectedError("빈 경로");
  if (p.startsWith("/")) throw new TarballRejectedError(`절대 경로: ${p}`);
  if (p.includes("\\") || p.includes("\0") || /^[A-Za-z]:/.test(p)) {
    throw new TarballRejectedError(`허용하지 않는 문자가 든 경로: ${p}`);
  }
  if (p.split("/").includes("..")) throw new TarballRejectedError(`'..'이 든 경로: ${p}`);
}

function validate(entries: Entry[]): Entry[] {
  const symlinks = new Set(entries.filter((e) => e.kind === "symlink").map((e) => normalize(e.path)));

  for (const entry of entries) {
    const segments = normalize(entry.path).split("/");
    // 링크 아래에 놓이는 항목: 링크를 따라가 밖에 쓸 수 있으므로 거부
    for (let i = 1; i < segments.length; i++) {
      if (symlinks.has(segments.slice(0, i).join("/"))) {
        throw new TarballRejectedError(`심볼릭 링크 아래의 항목: ${entry.path}`);
      }
    }
    if (entry.kind === "symlink") assertSymlinkInside(entry.path, entry.target, symlinks);
  }
  return entries;
}

/**
 * 링크 대상이 destDir 안에 머무는지 경로 구간 단위로 따라가며 확인한다.
 * 중간 구간이 다른 링크면 실제 위치를 문자열로 알 수 없으므로 거부한다("l/.."처럼 링크를 거쳐 올라가기 방지).
 */
function assertSymlinkInside(linkPath: string, target: string, symlinks: ReadonlySet<string>): void {
  if (target === "" || target.startsWith("/") || target.includes("\\") || target.includes("\0") || /^[A-Za-z]:/.test(target)) {
    throw new TarballRejectedError(`destDir 밖을 가리킬 수 있는 링크: ${linkPath} -> ${target}`);
  }
  const resolved = normalize(linkPath).split("/").slice(0, -1);
  const parts = target.split("/").filter((s) => s !== "" && s !== ".");
  parts.forEach((part, i) => {
    if (part === "..") {
      if (resolved.length === 0) throw new TarballRejectedError(`destDir 밖을 가리키는 링크: ${linkPath} -> ${target}`);
      resolved.pop();
      return;
    }
    resolved.push(part);
    if (i < parts.length - 1 && symlinks.has(resolved.join("/"))) {
      throw new TarballRejectedError(`다른 링크를 거쳐 가는 링크: ${linkPath} -> ${target}`);
    }
  });
}

function normalize(p: string): string {
  return p.split("/").filter((s) => s !== "" && s !== ".").join("/");
}

async function writeEntries(entries: Entry[], destDir: string): Promise<void> {
  const root = path.resolve(destDir);
  await mkdir(root, { recursive: true });
  if ((await readdir(root)).length > 0) {
    // 이미 있던 링크를 따라 밖에 쓰는 일을 막기 위해 빈 디렉터리에만 푼다
    throw new TarballRejectedError(`destDir가 비어 있지 않음: ${destDir}`);
  }

  const target = (p: string): string => {
    const full = path.resolve(root, p);
    // 위 검사로 이미 막혔지만, 쓰기 직전에 한 번 더 확인한다
    if (full !== root && !full.startsWith(root + path.sep)) throw new TarballRejectedError(`destDir 밖 경로: ${p}`);
    return full;
  };

  for (const entry of entries) {
    if (entry.kind === "dir") await mkdir(target(entry.path), { recursive: true });
  }
  for (const entry of entries) {
    if (entry.kind !== "file") continue;
    const full = target(entry.path);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, entry.data, { mode: (entry.mode & 0o111) !== 0 ? 0o755 : 0o644, flag: "wx" });
  }
  // 링크는 마지막에 만든다: 이후에 링크를 따라가는 쓰기가 없다
  for (const entry of entries) {
    if (entry.kind !== "symlink") continue;
    const full = target(entry.path);
    await mkdir(path.dirname(full), { recursive: true });
    await symlink(entry.target, full);
  }
}

function verifyChecksum(header: Buffer): void {
  const expected = readOctal(header, 148, 8);
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0);
  if (sum !== expected) throw new TarballRejectedError("tar 헤더 체크섬 불일치");
}

function readOctal(buf: Buffer, start: number, length: number): number {
  const first = buf[start] ?? 0;
  if ((first & 0x80) !== 0) throw new TarballRejectedError("지원하지 않는 크기 표기(base-256)");
  const text = cString(buf, start, length).trim();
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text)) throw new TarballRejectedError(`잘못된 8진수 칸: ${text}`);
  return parseInt(text, 8);
}

function cString(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, start + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString("utf8");
}

/** pax 확장 헤더: "<길이> <키>=<값>\n" 반복 */
function parsePax(data: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) break;
    const len = Number(data.subarray(offset, space).toString("utf8"));
    if (!Number.isInteger(len) || len <= 0 || offset + len > data.length) {
      throw new TarballRejectedError("잘못된 pax 헤더");
    }
    const record = data.subarray(space + 1, offset + len - 1).toString("utf8");
    const eq = record.indexOf("=");
    if (eq !== -1) out.set(record.slice(0, eq), record.slice(eq + 1));
    offset += len;
  }
  return out;
}
