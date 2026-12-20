// @vitest-environment node
/**
 * P1-2 regression guard: the probe/bench/smoke default path must never launch
 * the app (which pops a visible window and a tray icon) without the explicit
 * opt-in, and no pass condition may require a visible main window.
 *
 * `win_probe.py self-test` exercises the probe's pure decision logic with no
 * OS side effects; a mutated copy that re-requires window visibility must make
 * that self-test fail, proving the guard is real.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const DESKTOP_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PROBE_HELPER = path.join(DESKTOP_ROOT, "tests", "smoke", "helpers", "win_probe.py");
const BENCH_SCRIPT = path.join(DESKTOP_ROOT, "scripts", "bench-startup.mjs");
const SMOKE_SCRIPT = path.join(DESKTOP_ROOT, "tests", "smoke", "desktop-smoke.mjs");
const OPT_IN_ENV = "PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "phq-m1-07-probe-"));
  tempDirs.push(dir);
  return dir;
}

function runProbeSelfTest(helperPath: string) {
  return spawnSync("python", ["-I", "-B", helperPath, "self-test"], {
    encoding: "utf8",
    windowsHide: true,
  });
}

/** Patterns that would mean a pass condition requires a visible main window. */
const FORBIDDEN_VISIBILITY_REQUIREMENTS: Array<[RegExp, string]> = [
  [/mainWindowVisibleAndResponsive/, "smoke check that required a visible main window"],
  [/window\.visible\s*!==\s*true/, "bench assertion that required a visible main window"],
  [/probe\.window\?\.visible\s*===\s*true/, "smoke assertion that required a visible main window"],
  [/main window was not visible/i, "probe error that required a visible main window"],
  [/main_window\["visible"\]/, "probe pass condition that required a visible main window"],
];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("win_probe self-test", () => {
  it("passes with no OS side effects", () => {
    const result = runProbeSelfTest(PROBE_HELPER);
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(result.stdout) as { ok: boolean; failures: string[] };
    expect(report.ok).toBe(true);
    expect(report.failures).toEqual([]);
  });

  it("fails when a mutated copy re-requires window visibility for readiness", () => {
    // Normalize CRLF first: a checkout with core.autocrlf=true has CRLF here.
    const source = readFileSync(PROBE_HELPER, "utf8").replace(/\r\n/g, "\n");
    const original = "    if window is None or not responsive:\n        return False";
    expect(source).toContain(original);
    const mutated = source.replace(
      original,
      "    if window is None or not responsive or not window.get(\"visible\"):\n        return False",
    );
    expect(mutated).not.toBe(source);
    const dir = makeTempDir();
    const mutatedPath = path.join(dir, "win_probe_mutated.py");
    writeFileSync(mutatedPath, mutated, "utf8");
    const result = runProbeSelfTest(mutatedPath);
    expect(result.status).toBe(1);
    const report = JSON.parse(result.stdout) as { ok: boolean; failures: string[] };
    expect(report.ok).toBe(false);
    expect(report.failures).toContain(
      "readiness: hidden responsive window with ipc is ready",
    );
  });
});

describe("default path refuses visible-window launches", () => {
  it("probe, bench and smoke all reference the explicit opt-in gate", () => {
    for (const file of [PROBE_HELPER, BENCH_SCRIPT, SMOKE_SCRIPT]) {
      expect(readFileSync(file, "utf8"), file).toContain(OPT_IN_ENV);
    }
  });

  it("no shipped source requires a visible main window as a pass condition", () => {
    for (const file of [PROBE_HELPER, BENCH_SCRIPT, SMOKE_SCRIPT]) {
      const source = readFileSync(file, "utf8");
      for (const [pattern, description] of FORBIDDEN_VISIBILITY_REQUIREMENTS) {
        expect(source, `${file}: ${description}`).not.toMatch(pattern);
      }
    }
  });
});
