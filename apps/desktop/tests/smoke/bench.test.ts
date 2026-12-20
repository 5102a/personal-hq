// @vitest-environment node
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  BENCH_SCHEMA,
  REQUIRED_SAMPLE_COUNT,
  REF_LABELS,
  computeStats,
  createProbeRunner,
  findSensitiveStrings,
  runBench,
  validateBenchReport,
} from "../../scripts/bench-startup.mjs";

const BENCH_SCRIPT = fileURLToPath(
  new URL("../../scripts/bench-startup.mjs", import.meta.url),
);
const FAKE_PE = {
  size: 8_802_304,
  machine: 0x8664,
  magic: 0x20b,
  subsystem: 2,
  dllCharacteristics: 0x8160,
};
const ENVIRONMENT = {
  os: "windows",
  osVersion: "10.0.26300",
  arch: "x64",
  node: "v24.19.0",
  cpu: { model: "Synthetic CPU", logicalCores: 8 },
  memoryGiB: 32,
};
const GIT_INFO = { head: "0".repeat(40), branch: "feat/desktop-m1-07-bench-smoke", dirty: false };

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "phq-m1-07-bench-"));
  tempDirs.push(dir);
  return dir;
}

function makeFakeExe(): string {
  const dir = makeTempDir();
  const exe = path.join(dir, "personal-hq-desktop.exe");
  writeFileSync(exe, "synthetic-exe", "utf8");
  return exe;
}

function probeResult(startupMs: number, overrides: Record<string, unknown> = {}) {
  const window = {
    hwnd: 1,
    pid: 2,
    className: "Tauri Window",
    title: "Personal HQ",
    visible: true,
  };
  return {
    ok: true,
    startupMs,
    windowReadyMs: Math.min(startupMs, 120),
    rendererIpcReadyMs: startupMs,
    rendererIpcProcesses: [{ pid: 4, ppid: 2, name: "node.exe" }],
    window,
    windowResponsive: true,
    visibleAppWindows: [window],
    newVisibleWindows: [window],
    tray: { available: true, before: 5, after: 6, added: 1 },
    processAliveAtReady: true,
    consoleWindows: [],
    unexpectedVisibleWindows: [],
    processTree: {
      root: { pid: 2, name: "personal-hq-desktop.exe" },
      descendants: [
        { pid: 3, ppid: 2, name: "msedgewebview2.exe" },
        { pid: 4, ppid: 2, name: "node.exe" },
      ],
      descendantNames: ["msedgewebview2.exe", "node.exe"],
      consoleChildProcesses: [],
    },
    shutdown: { cleanExit: true, exitCode: 0, method: "wm_quit", exitWaitMs: 12.5 },
    leftoverDescendants: [],
    ...overrides,
  };
}

function hiddenProbeResult(startupMs: number, overrides: Record<string, unknown> = {}) {
  const window = {
    hwnd: 1,
    pid: 2,
    className: "Tauri Window",
    title: "Personal HQ",
    visible: false,
  };
  return probeResult(startupMs, {
    window,
    visibleAppWindows: [],
    newVisibleWindows: [],
    tray: { available: true, before: 5, after: 5, added: 0 },
    ...overrides,
  });
}

function envWithoutOptIn(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW;
  return env;
}

function envWithOptIn(): NodeJS.ProcessEnv {
  return { ...envWithoutOptIn(), PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW: "1" };
}

async function runWithFakeProbe(
  overrides: Record<string, unknown> = {},
  probeOverrides: Record<string, unknown> = {},
) {
  const workDir = makeTempDir();
  const outPath = path.join(workDir, "report.json");
  const calls: Array<Record<string, unknown>> = [];
  const result = await runBench({
    exePath: makeFakeExe(),
    samples: 3,
    allowFewerThanRequired: true,
    ref: "Ref-Dev",
    workDir,
    keepWorkDir: true,
    outPath,
    readPe: () => FAKE_PE,
    gitInfo: GIT_INFO,
    environment: ENVIRONMENT,
    now: () => new Date("2026-12-20T00:00:00.000Z"),
    logLines: 200,
    probeRunner: async (config: Record<string, unknown>) => {
      calls.push(config);
      return probeResult(400 + calls.length * 25, probeOverrides);
    },
    ...overrides,
  });
  return { ...result, calls, workDir, outPath };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("computeStats", () => {
  it("uses the mean of the two middle values for an even sample count", () => {
    const stats = computeStats([10, 20, 30, 40]);
    expect(stats.count).toBe(4);
    expect(stats.medianMs).toBe(25);
    expect(stats.minMs).toBe(10);
    expect(stats.maxMs).toBe(40);
    expect(stats.meanMs).toBe(25);
    expect(stats.p95Method).toBe("nearest-rank");
  });

  it("uses nearest-rank p95 and the middle value for an odd sample count", () => {
    const values = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const stats = computeStats(values);
    expect(stats.medianMs).toBe(5.5);
    expect(stats.p95Ms).toBe(10);
    expect(computeStats([42]).medianMs).toBe(42);
  });

  it("rejects empty and non-finite samples", () => {
    expect(() => computeStats([])).toThrow();
    expect(() => computeStats([Number.NaN])).toThrow();
  });
});

describe("validateBenchReport", () => {
  it("accepts a report produced by runBench and rejects every broken variant", async () => {
    const { report } = await runWithFakeProbe();
    expect(report.schema).toBe(BENCH_SCHEMA);
    expect(report.ref).toBe("Ref-Dev");
    expect(report.sampleCount).toBe(3);
    expect(report.meetsRequiredSampleCount).toBe(false);
    expect(validateBenchReport(report, { minimumSamples: 1 })).toEqual({ ok: true, errors: [] });
    expect(validateBenchReport(report).ok).toBe(false);

    const broken = [
      (copy: Record<string, unknown>) => ({ ...copy, schema: "desktop-bench/v2" }),
      (copy: Record<string, unknown>) => ({ ...copy, ref: "Ref-Prod" }),
      (copy: Record<string, unknown>) => ({
        ...copy,
        samples: (copy.samples as unknown[]).map((sample, index) =>
          index === 0 ? { ...(sample as object), consoleWindows: 1 } : sample,
        ),
      }),
      (copy: Record<string, unknown>) => ({
        ...copy,
        samples: (copy.samples as unknown[]).map((sample, index) =>
          index === 1 ? { ...(sample as object), leftoverDescendants: 2 } : sample,
        ),
      }),
      (copy: Record<string, unknown>) => ({
        ...copy,
        samples: (copy.samples as unknown[]).map((sample, index) =>
          index === 2 ? { ...(sample as object), cleanExit: false, exitCode: 101 } : sample,
        ),
      }),
      (copy: Record<string, unknown>) => ({
        ...copy,
        stats: { ...(copy.stats as object), medianMs: 1 },
      }),
      (copy: Record<string, unknown>) => ({ ...copy, git: { head: "nope", branch: "b", dirty: false } }),
      (copy: Record<string, unknown>) => ({
        ...copy,
        environment: {
          ...(copy.environment as object),
          cpu: { model: "C:\\Users\\someone\\cpu", logicalCores: 8 },
        },
      }),
      (copy: Record<string, unknown>) => ({
        ...copy,
        app: { ...(copy.app as object), pe: { subsystem: 3 } },
      }),
      (copy: Record<string, unknown>) => ({
        ...copy,
        app: { ...(copy.app as object), sha256: "not-a-digest" },
      }),
      (copy: Record<string, unknown>) => ({
        ...copy,
        userVisibleArtifacts: {
          ...(copy.userVisibleArtifacts as object),
          requireWindowless: true,
        },
      }),
      (copy: Record<string, unknown>) => ({ ...copy, command: "" }),
    ];
    for (const mutate of broken) {
      const copy = JSON.parse(JSON.stringify(report)) as Record<string, unknown>;
      const validation = validateBenchReport(mutate(copy), { minimumSamples: 1 });
      expect(validation.ok, validation.errors.join("; ")).toBe(false);
      expect(validation.errors.length).toBeGreaterThan(0);
    }
    expect(validateBenchReport(null).ok).toBe(false);
  });

  it("flags personal paths and private network literals", () => {
    // The placeholder values are assembled at runtime so the repository itself
    // keeps no literal home-directory or private-LAN string that the OSS
    // hygiene scan would reject; the detector still sees the real shapes.
    const macHomePath = `/${"Users"}/someone/file`;
    const lanUrl = `http://${["192", "168", "0", "10"].join(".")}:8765`;

    expect(findSensitiveStrings({ value: "C:\\Users\\someone\\file" }).length).toBe(1);
    expect(findSensitiveStrings({ value: macHomePath }).length).toBe(1);
    expect(findSensitiveStrings({ value: lanUrl }).length).toBe(1);
    expect(findSensitiveStrings({ value: "https://example.invalid/api" })).toEqual([]);
  });
});

describe("runBench with a fake probe", () => {
  it("isolates every sample, records raw samples, and writes a valid report", async () => {
    const { report, calls, workDir, outPath } = await runWithFakeProbe();

    expect(calls).toHaveLength(3);
    const webviewFolders = new Set<string>();
    for (const call of calls) {
      const env = call.env as Record<string, string>;
      expect(existsSync(env.DESKTOP_HOME)).toBe(true);
      expect(existsSync(env.PA_HOME)).toBe(true);
      expect(env.DESKTOP_HOME.startsWith(workDir)).toBe(true);
      expect(env.PA_HOME.startsWith(workDir)).toBe(true);
      webviewFolders.add(env.WEBVIEW2_USER_DATA_FOLDER);
    }
    expect(webviewFolders.size).toBe(3);

    expect(report.samples.map((sample: { startupMs: number }) => sample.startupMs)).toEqual([
      425, 450, 475,
    ]);
    expect(report.stats).toEqual(computeStats([425, 450, 475]));
    expect(report.zeroPopup.descendantProcessNames).toEqual(["msedgewebview2.exe", "node.exe"]);
    expect(report.zeroPopup.cleanExitSamples).toBe(3);
    expect(report.dataset.counts.logLines).toBe(200);

    const written = JSON.parse(readFileSync(outPath, "utf8")) as Record<string, unknown>;
    expect(validateBenchReport(written, { minimumSamples: 1 }).ok).toBe(true);
    expect(REF_LABELS).toContain(report.ref);
  });

  it("refuses fewer than the required samples unless the harness flag is set", async () => {
    await expect(
      runBench({
        exePath: makeFakeExe(),
        samples: 3,
        readPe: () => FAKE_PE,
        gitInfo: GIT_INFO,
        environment: ENVIRONMENT,
        probeRunner: async () => probeResult(400),
      }),
    ).rejects.toMatchObject({ code: "invalid-arguments" });
    expect(REQUIRED_SAMPLE_COUNT).toBe(30);
  });

  it("records visibility and tray evidence in userVisibleArtifacts", async () => {
    const { report } = await runWithFakeProbe();
    expect(report.userVisibleArtifacts).toEqual({
      optInEnvVar: "PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW",
      requireWindowless: false,
      samplesWithVisibleWindow: 3,
      visibleAppWindowsObserved: 3,
      trayIconsAddedTotal: 3,
      trayCheckAvailableSamples: 3,
    });
    expect(report.app.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(report.samples[0].readyWindowVisible).toBe(true);
    expect(report.samples[0].windowResponsive).toBe(true);
  });

  it("accepts a hidden app window: visibility is evidence, not a pass condition", async () => {
    const workDir = makeTempDir();
    const outPath = path.join(workDir, "report.json");
    const { report } = await runBench({
      exePath: makeFakeExe(),
      samples: 2,
      allowFewerThanRequired: true,
      workDir,
      outPath,
      readPe: () => FAKE_PE,
      gitInfo: GIT_INFO,
      environment: ENVIRONMENT,
      logLines: 50,
      probeRunner: async () => hiddenProbeResult(400),
    });
    expect(report.samples.every((sample: { readyWindowVisible: boolean }) => sample.readyWindowVisible === false)).toBe(true);
    expect(report.userVisibleArtifacts.samplesWithVisibleWindow).toBe(0);
    expect(report.userVisibleArtifacts.trayIconsAddedTotal).toBe(0);
    expect(validateBenchReport(report, { minimumSamples: 1 }).ok).toBe(true);
  });

  it("fails when --require-windowless sees a visible window or a tray icon", async () => {
    const base = {
      samples: 2,
      allowFewerThanRequired: true,
      requireWindowless: true,
      readPe: () => FAKE_PE,
      gitInfo: GIT_INFO,
      environment: ENVIRONMENT,
      logLines: 50,
    };
    await expect(
      runBench({
        ...base,
        exePath: makeFakeExe(),
        workDir: makeTempDir(),
        outPath: path.join(makeTempDir(), "report.json"),
        probeRunner: async () => probeResult(400),
      }),
    ).rejects.toMatchObject({ code: "visible-window-observed" });
    await expect(
      runBench({
        ...base,
        exePath: makeFakeExe(),
        workDir: makeTempDir(),
        outPath: path.join(makeTempDir(), "report.json"),
        probeRunner: async () =>
          hiddenProbeResult(400, { tray: { available: true, before: 5, after: 6, added: 1 } }),
      }),
    ).rejects.toMatchObject({ code: "tray-icon-observed" });
    await expect(
      runBench({
        ...base,
        exePath: makeFakeExe(),
        workDir: makeTempDir(),
        outPath: path.join(makeTempDir(), "report.json"),
        probeRunner: async () =>
          hiddenProbeResult(400, { tray: { available: false, before: null, after: null, added: null } }),
      }),
    ).rejects.toMatchObject({ code: "tray-check-unavailable" });
    const { report } = await runBench({
      ...base,
      exePath: makeFakeExe(),
      workDir: makeTempDir(),
      outPath: path.join(makeTempDir(), "report.json"),
      probeRunner: async () => hiddenProbeResult(400),
    });
    expect(report.userVisibleArtifacts.requireWindowless).toBe(true);
    expect(validateBenchReport(report, { minimumSamples: 1 }).ok).toBe(true);
  });

  it("refuses to run without a probe runner unless the visible-window opt-in is set", async () => {
    const saved = process.env.PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW;
    delete process.env.PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW;
    try {
      await expect(
        runBench({
          exePath: makeFakeExe(),
          samples: 30,
          readPe: () => FAKE_PE,
          gitInfo: GIT_INFO,
          environment: ENVIRONMENT,
        }),
      ).rejects.toMatchObject({ code: "visible-window-opt-in-required" });
      const runner = createProbeRunner();
      await expect(runner({ exe: "x", timeoutMs: 100 })).rejects.toMatchObject({
        code: "visible-window-opt-in-required",
      });
    } finally {
      if (saved === undefined) {
        delete process.env.PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW;
      } else {
        process.env.PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW = saved;
      }
    }
  });

  it("writes no report when the probe observes a console window or a leftover process", async () => {
    const failingProbes: Array<Record<string, unknown>> = [
      { consoleWindows: [{ hwnd: 9, className: "ConsoleWindowClass" }] },
      { unexpectedVisibleWindows: [{ hwnd: 9, className: "SomePopup" }] },
      { leftoverDescendants: [{ pid: 5, name: "node.exe" }] },
      { shutdown: { cleanExit: false, exitCode: 101 } },
      { processAliveAtReady: false },
      { windowResponsive: false },
      { rendererIpcProcesses: [] },
    ];
    for (const probeOverrides of failingProbes) {
      const workDir = makeTempDir();
      const outPath = path.join(workDir, "report.json");
      await expect(
        runBench({
          exePath: makeFakeExe(),
          samples: 2,
          allowFewerThanRequired: true,
          workDir,
          outPath,
          readPe: () => FAKE_PE,
          gitInfo: GIT_INFO,
          environment: ENVIRONMENT,
          logLines: 50,
          probeRunner: async () => probeResult(400, probeOverrides),
        }),
      ).rejects.toMatchObject({ code: "probe-failed" });
      expect(existsSync(outPath)).toBe(false);
    }
  });

  it("fails with a build hint when the executable is missing", async () => {
    const outPath = path.join(makeTempDir(), "report.json");
    await expect(
      runBench({
        exePath: path.join(os.tmpdir(), "phq-missing-executable.exe"),
        samples: 30,
        outPath,
        readPe: () => FAKE_PE,
        gitInfo: GIT_INFO,
        environment: ENVIRONMENT,
        probeRunner: async () => probeResult(400),
      }),
    ).rejects.toMatchObject({ code: "missing-executable" });
    expect(existsSync(outPath)).toBe(false);
  });
});

describe("bench CLI", () => {
  it("refuses to run by default (exit 3) without creating a report or launching anything", () => {
    const outPath = path.join(makeTempDir(), "report.json");
    const result = spawnSync(
      process.execPath,
      [BENCH_SCRIPT, "--exe", makeFakeExe(), "--out", outPath],
      { encoding: "utf8", windowsHide: true, env: envWithoutOptIn() },
    );
    expect(result.status).toBe(3);
    expect(result.stderr).toMatch(/visible-window-opt-in-required/);
    expect(result.stderr).toMatch(/PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW/);
    expect(existsSync(outPath)).toBe(false);
  });

  it("exits 2 without writing a report when the executable is missing (opt-in set)", () => {
    const outPath = path.join(makeTempDir(), "report.json");
    const result = spawnSync(
      process.execPath,
      [
        BENCH_SCRIPT,
        "--exe",
        path.join(os.tmpdir(), "phq-missing-executable.exe"),
        "--out",
        outPath,
      ],
      { encoding: "utf8", windowsHide: true, env: envWithOptIn() },
    );
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/build it first/);
    expect(existsSync(outPath)).toBe(false);
  });

  it("rejects fewer than 30 samples without the harness flag (opt-in set)", () => {
    const result = spawnSync(
      process.execPath,
      [BENCH_SCRIPT, "--exe", makeFakeExe(), "--samples", "3"],
      { encoding: "utf8", windowsHide: true, env: envWithOptIn() },
    );
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/at least 30/);
  });
});
