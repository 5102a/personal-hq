// @vitest-environment node
/**
 * Regression guard for P1-1: on a Windows checkout with system-level
 * `core.autocrlf=true`, a `.mjs` file that starts with a `#!` shebang gets CRLF
 * line endings and Vite/Vitest's module transform rejects it, so the test file
 * fails to collect. The repo invokes these scripts with `node <file>.mjs`, so
 * the shebang is unnecessary and is forbidden here at the byte level.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const DESKTOP_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SCAN_DIRECTORIES = ["scripts", path.join("tests", "smoke")];

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "phq-m1-07-eol-"));
  tempDirs.push(dir);
  return dir;
}

function listMjsFiles(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      found.push(...listMjsFiles(full));
    } else if (entry.name.endsWith(".mjs")) {
      found.push(full);
    }
  }
  return found.sort();
}

/** True when the file starts with the two-byte `#!` shebang marker. */
function hasShebang(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x23 && bytes[1] === 0x21;
}

function toCrlf(bytes: Uint8Array): Buffer {
  const text = Buffer.from(bytes).toString("utf8").replace(/\r\n/g, "\n");
  return Buffer.from(text.replace(/\n/g, "\r\n"), "utf8");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("mjs shebang/CRLF guard", () => {
  it("no .mjs file under scripts/ or tests/smoke/ starts with a shebang", () => {
    const files = SCAN_DIRECTORIES.flatMap((relative) =>
      listMjsFiles(path.join(DESKTOP_ROOT, relative)),
    );
    expect(files.length).toBeGreaterThan(0);
    const offenders = files
      .filter((file) => hasShebang(readFileSync(file)))
      .map((file) => path.relative(DESKTOP_ROOT, file).split(path.sep).join("/"));
    expect(offenders).toEqual([]);
  });

  it("the guard rejects a shebang+CRLF sample and accepts the same content without a shebang", () => {
    const sample = "#!/usr/bin/env node\r\nexport const value = 1;\r\n";
    const bytes = Buffer.from(sample, "utf8");
    expect(hasShebang(bytes)).toBe(true);
    expect(hasShebang(bytes.subarray(2))).toBe(false);
  });

  it("CRLF line endings alone do not break parsing of the shipped .mjs scripts", () => {
    const dir = makeTempDir();
    for (const relative of [
      "scripts/bench-startup.mjs",
      "scripts/generate-dataset.mjs",
      path.join("tests", "smoke", "desktop-smoke.mjs"),
    ]) {
      const source = readFileSync(path.join(DESKTOP_ROOT, relative));
      const crlfCopy = path.join(dir, path.basename(relative));
      writeFileSync(crlfCopy, toCrlf(source));
      const check = spawnSync(process.execPath, ["--check", crlfCopy], {
        encoding: "utf8",
        windowsHide: true,
      });
      expect(check.status, `${relative}: ${check.stderr}`).toBe(0);
    }
  });

  it("documents that Node tolerates shebang+CRLF, so the byte guard is the real defense", () => {
    // Node's own parser tolerates the shebang; the failure happens in the
    // Vite/Vitest module transform, which is why the guard is byte-level and
    // runs as part of `pnpm test` instead of relying on Node parsing.
    const dir = makeTempDir();
    const crlfWithShebang = path.join(dir, "shebang-crlf.mjs");
    writeFileSync(crlfWithShebang, "#!/usr/bin/env node\r\nexport const value = 1;\r\n");
    const check = spawnSync(process.execPath, ["--check", crlfWithShebang], {
      encoding: "utf8",
      windowsHide: true,
    });
    expect(check.status).toBe(0);
    expect(hasShebang(readFileSync(crlfWithShebang))).toBe(true);
  });
});
