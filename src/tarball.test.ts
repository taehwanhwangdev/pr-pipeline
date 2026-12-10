import { lstat, mkdtemp, readFile, readlink, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildTarGz, TOP, type TarEntry } from "../test/helpers/tar.js";
import { extractTarGz, TarballRejectedError, type ExtractLimits } from "./tarball.js";

const LIMITS: ExtractLimits = { maxCompressedBytes: 1024 * 1024, maxUnpackedBytes: 4 * 1024 * 1024 };

let work: string;
let dest: string;

beforeEach(async () => {
  work = await mkdtemp(path.join(tmpdir(), "tarball-test-"));
  dest = path.join(work, "dest");
});

afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

/** 거부되고, destDir 안에도 밖(work)에도 아무것도 쓰이지 않았는지 */
async function expectRejectedWithoutWrites(entries: TarEntry[], limits: ExtractLimits = LIMITS): Promise<void> {
  await expect(extractTarGz(buildTarGz(entries), dest, limits)).rejects.toThrow(TarballRejectedError);
  const workEntries = await readdir(work);
  expect(workEntries.filter((e) => e !== "dest")).toEqual([]);
  if (workEntries.includes("dest")) expect(await readdir(dest)).toEqual([]);
}

describe("extractTarGz", () => {
  it("최상위 디렉터리를 떼고 파일·디렉터리·안쪽 링크를 푼다", async () => {
    const files = await extractTarGz(
      buildTarGz([
        { type: "dir", path: TOP },
        { type: "dir", path: `${TOP}src/` },
        { type: "file", path: `${TOP}src/math.ts`, content: "export const x = 1;\n" },
        { type: "file", path: `${TOP}run.sh`, content: "#!/bin/sh\n", mode: 0o755 },
        { type: "symlink", path: `${TOP}docs/link.ts`, target: "../src/math.ts" },
        { type: "pax-file", path: `${TOP}${"long/".repeat(30)}deep.txt`, content: "deep" },
      ]),
      dest,
      LIMITS,
    );

    expect(files.sort()).toEqual(["docs/link.ts", `${"long/".repeat(30)}deep.txt`, "run.sh", "src/math.ts"].sort());
    expect(await readFile(path.join(dest, "src/math.ts"), "utf8")).toBe("export const x = 1;\n");
    expect((await lstat(path.join(dest, "run.sh"))).mode & 0o111).not.toBe(0);
    expect(await readlink(path.join(dest, "docs/link.ts"))).toBe("../src/math.ts");
    expect(await readFile(path.join(dest, `${"long/".repeat(30)}deep.txt`), "utf8")).toBe("deep");
  });

  it("'..' 경로 → 거부, 아무것도 쓰지 않음", async () => {
    await expectRejectedWithoutWrites([
      { type: "file", path: `${TOP}ok.txt`, content: "ok" },
      { type: "file", path: `${TOP}../../escape.txt`, content: "x" },
    ]);
  });

  it("절대 경로 → 거부", async () => {
    await expectRejectedWithoutWrites([{ type: "file", path: "/tmp/escape.txt", content: "x" }]);
  });

  it("destDir 밖을 가리키는 링크 → 거부 (상대 '..' / 절대 경로)", async () => {
    await expectRejectedWithoutWrites([{ type: "symlink", path: `${TOP}out`, target: "../../etc/passwd" }]);
    await expectRejectedWithoutWrites([{ type: "symlink", path: `${TOP}out`, target: "/etc/passwd" }]);
  });

  it("다른 링크를 거쳐 밖으로 나가는 링크 → 거부 (l -> . , m -> l/..)", async () => {
    await expectRejectedWithoutWrites([
      { type: "symlink", path: `${TOP}l`, target: "." },
      { type: "symlink", path: `${TOP}m`, target: "l/.." },
    ]);
  });

  it("링크 아래에 놓이는 항목 → 거부 (링크를 따라 밖에 쓰기 방지)", async () => {
    await expectRejectedWithoutWrites([
      { type: "symlink", path: `${TOP}sub`, target: "inner" },
      { type: "file", path: `${TOP}sub/x.txt`, content: "x" },
    ]);
  });

  it("하드 링크 → 거부", async () => {
    await expectRejectedWithoutWrites([
      { type: "file", path: `${TOP}a.txt`, content: "a" },
      { type: "hardlink", path: `${TOP}b.txt`, target: `${TOP}a.txt` },
    ]);
  });

  it("받은 크기(압축) 상한 초과 → 거부", async () => {
    const gz = buildTarGz([{ type: "file", path: `${TOP}a.txt`, content: "a" }]);
    await expect(extractTarGz(gz, dest, { ...LIMITS, maxCompressedBytes: gz.length - 1 })).rejects.toThrow(
      /크기 상한 초과/,
    );
  });

  it("푼 크기 상한 초과 → 거부 (압축이 잘 되는 큰 파일)", async () => {
    await expectRejectedWithoutWrites(
      [{ type: "file", path: `${TOP}zeros.bin`, content: Buffer.alloc(2 * 1024 * 1024, 0) }],
      { maxCompressedBytes: 1024 * 1024, maxUnpackedBytes: 1024 * 1024 },
    );
  });

  it("destDir가 비어 있지 않으면 거부 (이미 있던 링크를 따라 쓰기 방지)", async () => {
    await extractTarGz(buildTarGz([{ type: "file", path: `${TOP}a.txt`, content: "a" }]), dest, LIMITS);
    await writeFile(path.join(dest, "extra.txt"), "x");
    await expect(
      extractTarGz(buildTarGz([{ type: "file", path: `${TOP}b.txt`, content: "b" }]), dest, LIMITS),
    ).rejects.toThrow(/비어 있지 않음/);
  });

  it("gzip이 아니면 거부", async () => {
    await expect(extractTarGz(Buffer.from("not gzip"), dest, LIMITS)).rejects.toThrow(TarballRejectedError);
    await expect(extractTarGz(gzipSync(Buffer.from("x".repeat(600))), dest, LIMITS)).rejects.toThrow(
      TarballRejectedError,
    );
  });
});
