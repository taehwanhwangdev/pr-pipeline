import { gzipSync } from "node:zlib";

// 테스트용 tar(.tar.gz) 만들기. 운영 코드(src/tarball.ts)를 쓰지 않고 ustar 형식을 여기서 따로 쓴다.

export type TarEntry =
  | { type: "file"; path: string; content?: string | Buffer; mode?: number }
  | { type: "dir"; path: string }
  | { type: "symlink"; path: string; target: string }
  | { type: "hardlink"; path: string; target: string }
  /** pax 확장 헤더로 긴 경로를 주는 파일 */
  | { type: "pax-file"; path: string; content?: string };

const BLOCK = 512;

function header(name: string, size: number, typeflag: string, linkname = "", mode = 0o644): Buffer {
  const h = Buffer.alloc(BLOCK, 0);
  h.write(name.slice(0, 100), 0, "utf8");
  h.write(mode.toString(8).padStart(7, "0") + "\0", 100, "ascii");
  h.write("0000000\0", 108, "ascii");
  h.write("0000000\0", 116, "ascii");
  h.write(size.toString(8).padStart(11, "0") + "\0", 124, "ascii");
  h.write("00000000000\0", 136, "ascii");
  h.write("        ", 148, "ascii");
  h.write(typeflag, 156, "ascii");
  h.write(linkname.slice(0, 100), 157, "utf8");
  h.write("ustar\0", 257, "ascii");
  h.write("00", 263, "ascii");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  return h;
}

function pad(data: Buffer): Buffer {
  const rest = data.length % BLOCK;
  return rest === 0 ? data : Buffer.concat([data, Buffer.alloc(BLOCK - rest, 0)]);
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let len = body.length + 1;
  while (String(len).length + body.length !== len) len = String(len).length + body.length;
  return `${String(len)}${body}`;
}

export function buildTar(entries: readonly TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    switch (e.type) {
      case "file": {
        const data = Buffer.from(e.content ?? "");
        parts.push(header(e.path, data.length, "0", "", e.mode), pad(data));
        break;
      }
      case "dir":
        parts.push(header(e.path, 0, "5", "", 0o755));
        break;
      case "symlink":
        parts.push(header(e.path, 0, "2", e.target, 0o777));
        break;
      case "hardlink":
        parts.push(header(e.path, 0, "1", e.target));
        break;
      case "pax-file": {
        const pax = Buffer.from(paxRecord("path", e.path));
        parts.push(header("PaxHeader", pax.length, "x"), pad(pax));
        const data = Buffer.from(e.content ?? "");
        parts.push(header("placeholder", data.length, "0"), pad(data));
        break;
      }
    }
  }
  parts.push(Buffer.alloc(BLOCK * 2, 0));
  return Buffer.concat(parts);
}

export function buildTarGz(entries: readonly TarEntry[]): Buffer {
  return gzipSync(buildTar(entries));
}

/** GitHub tarball처럼 최상위 디렉터리 하나 아래에 항목을 둔다 */
export const TOP = "me-sample-abcdef0/";
