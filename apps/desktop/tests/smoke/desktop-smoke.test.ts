// @vitest-environment node
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  SMOKE_SCHEMA,
  runDesktopSmoke,
} from "./desktop-smoke.mjs";

const SMOKE_SCRIPT = fileURLToPath(new URL("./desktop-smoke.mjs", import.meta.url));
const FAKE_PE = {
  size: 8_802_304,
  machine: 0x8664,
  magic: 0x20b,
  subsystem: 2,
  dllCharacteristics: 0x8160,
};
const CLEAN_LINT = { errorCount: 0, restrictedSyntaxMessages: 0, restrictedFiles: [] };
const CLEAN_MARKUP = { occurrences: 0, files: [] };

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "phq-m1-07-smoke-"));
  tempDirs.push(dir);
  return dir;
}

function makeFakeExe(): string {
  const exe = path.join(makeTempDir(), "personal-hq-desktop.exe");
  writeFileSync(exe, "synthetic-exe", "utf8");
  return exe;
}

function probeResult(overrides: Record<string, unknown> = {}) {
  const window = {
    hwnd: 1,
    pid: 2,
    className: "Tauri Window",
    title: "Personal HQ",
    visible: true,
  };
  return {
    ok: true,
    startupMs: 512.5,
    windowReadyMs: 180.25,
    rendererIpcReadyMs: 512.5,
    rendererIpcProcesses: [{ pid: 4, ppid: 2, name: "node.exe" }],
    window,
    windowResponsive: true,
    visibleAppWindows: [window],
    newVisibleWindows: [window],
    tray: { available: true, before: 5, after: 6, added: 1 },
    postExitNewProcesses: [],
    processAliveAtReady: true,
    consoleWindows: [],
    unexpectedVisibleWindows: [],
    visibleTopLevelWindows: [window],
    processTree: {
      root: { pid: 2, name: "personal-hq-desktop.exe" },
      descendants: [
        { pid: 3, ppid: 2, name: "msedgewebview2.exe" },
        { pid: 4, ppid: 2, name: "node.exe" },
      ],
      descendantNames: ["msedgewebview2.exe", "node.exe"],
      consoleChildProcesses: [],
    },
    shutdown: { cleanExit: true, exitCode: 0, method: "wm_quit", exitWaitMs: 11.2 },
    leftoverDescendants: [],
    ...overrides,
  };
}

async function runSmoke(
  options: Record<string, unknown> = {},
  probeOverrides: Record<string, unknown> = {},
) {
  const workDir = makeTempDir();
  const calls: Array<Record<string, unknown>> = [];
  const summary = await runDesktopSmoke({
    exePath: makeFakeExe(),
    workDir,
    keepWorkDir: true,
    logLines: 120,
    readPe: () => FAKE_PE,
    lintRunner: async () => CLEAN_LINT,
    markupScanner: () => CLEAN_MARKUP,
    probeRunner: async (config: Record<string, unknown>) => {
      calls.push(config);
      return probeResult(probeOverrides);
    },
    ...options,
  });
  return { summary, calls, workDir };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("runDesktopSmoke", () => {
  it("passes every read-only check with an isolated synthetic dataset", async () => {
    const { summary, calls, workDir } = await runSmoke();

    expect(summary.schema).toBe(SMOKE_SCHEMA);
    expect(summary.ok).toBe(true);
    expect(Object.values(summary.checks).every(Boolean)).toBe(true);
    expect(summary.checks.peGuiSubsystem).toBe(true);
    expect(summary.checks.appWindowCreatedAndResponsive).toBe(true);
    expect(summary.windowResponsive).toBe(true);
    expect(summary.userVisibleArtifacts).toEqual({
      optInEnvVar: "PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW",
      visibleAppWindows: 1,
      newVisibleWindows: 1,
      trayCheckAvailable: true,
      trayIconsAdded: 1,
    });
    expect(summary.exeSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(summary.startupMs).toBe(512.5);
    expect(summary.processTree.descendantNames).toEqual(["msedgewebview2.exe", "node.exe"]);
    expect(summary.shutdown).toMatchObject({ cleanExit: true, exitCode: 0 });

    expect(calls).toHaveLength(1);
    const env = calls[0]?.env as Record<string, string>;
    expect(env.DESKTOP_HOME.startsWith(workDir)).toBe(true);
    expect(env.PA_HOME.startsWith(workDir)).toBe(true);
    expect(env.WEBVIEW2_USER_DATA_FOLDER.startsWith(workDir)).toBe(true);
    expect(existsSync(env.DESKTOP_HOME)).toBe(true);
    expect(existsSync(env.PA_HOME)).toBe(true);
    expect(calls[0]?.expectedTitle).toBe("Personal HQ");
  });

  it("writes the summary to --out when requested", async () => {
    const outPath = path.join(makeTempDir(), "smoke.json");
    const { summary } = await runSmoke({ outPath });
    const written = JSON.parse(readFileSync(outPath, "utf8")) as { ok: boolean; schema: string };
    expect(written.schema).toBe(SMOKE_SCHEMA);
    expect(written.ok).toBe(summary.ok);
  });

  it("reports failed checks instead of throwing when the app misbehaves", async () => {
    const consoleRun = await runSmoke(
      {},
      { consoleWindows: [{ hwnd: 9, className: "ConsoleWindowClass" }] },
    );
    expect(consoleRun.summary.ok).toBe(false);
    expect(consoleRun.summary.checks.zeroConsoleWindows).toBe(false);

    const leftoverRun = await runSmoke({}, { leftoverDescendants: [{ pid: 5, name: "node.exe" }] });
    expect(leftoverRun.summary.checks.zeroLeftoverDescendants).toBe(false);

    const exitRun = await runSmoke({}, { shutdown: { cleanExit: false, exitCode: 101 } });
    expect(exitRun.summary.checks.cleanExit).toBe(false);

    const probeRun = await runSmoke({}, { ok: false, error: "launch timed out" });
    expect(probeRun.summary.ok).toBe(false);
    expect(probeRun.summary.error).toBe("launch timed out");

    const lintRun = await runSmoke({
      lintRunner: async () => ({
        errorCount: 2,
        restrictedSyntaxMessages: 1,
        restrictedFiles: ["src/ipc/client.ts"],
      }),
    });
    expect(lintRun.summary.ok).toBe(false);
    expect(lintRun.summary.checks.rendererLintClean).toBe(false);
    expect(lintRun.summary.checks.rendererNoRestrictedNetworkOrMarkup).toBe(false);

    const markupRun = await runSmoke({
      markupScanner: () => ({ occurrences: 1, files: ["src/views/OverviewView.tsx"] }),
    });
    expect(markupRun.summary.checks.rendererNoRestrictedNetworkOrMarkup).toBe(false);

    const peRun = await runSmoke({
      readPe: () => ({ ...FAKE_PE, subsystem: 3 }),
    });
    expect(peRun.summary.ok).toBe(false);
    expect(peRun.summary.checks.peGuiSubsystem).toBe(false);
  });

  it("accepts a hidden app window: visibility is evidence, not a pass condition", async () => {
    const hiddenWindow = {
      hwnd: 1,
      pid: 2,
      className: "Tauri Window",
      title: "Personal HQ",
      visible: false,
    };
    const { summary } = await runSmoke({}, {
      window: hiddenWindow,
      visibleAppWindows: [],
      newVisibleWindows: [],
      visibleTopLevelWindows: [],
      tray: { available: true, before: 5, after: 5, added: 0 },
    });
    expect(summary.ok).toBe(true);
    expect(summary.checks.appWindowCreatedAndResponsive).toBe(true);
    expect(summary.userVisibleArtifacts.visibleAppWindows).toBe(0);
  });

  it("adds windowless pass conditions only when --require-windowless is requested", async () => {
    const visibleRun = await runSmoke({ requireWindowless: true });
    expect(visibleRun.summary.ok).toBe(false);
    expect(visibleRun.summary.checks.zeroVisibleAppWindows).toBe(false);
    expect(visibleRun.summary.checks.zeroTrayIconsAdded).toBe(false);

    const hiddenWindow = {
      hwnd: 1,
      pid: 2,
      className: "Tauri Window",
      title: "Personal HQ",
      visible: false,
    };
    const hiddenRun = await runSmoke({ requireWindowless: true }, {
      window: hiddenWindow,
      visibleAppWindows: [],
      newVisibleWindows: [],
      visibleTopLevelWindows: [],
      tray: { available: true, before: 5, after: 5, added: 0 },
    });
    expect(hiddenRun.summary.ok).toBe(true);
    expect(hiddenRun.summary.checks.zeroVisibleAppWindows).toBe(true);
    expect(hiddenRun.summary.checks.zeroTrayIconsAdded).toBe(true);

    const unavailableTrayRun = await runSmoke({ requireWindowless: true }, {
      window: hiddenWindow,
      visibleAppWindows: [],
      newVisibleWindows: [],
      visibleTopLevelWindows: [],
      tray: { available: false, before: null, after: null, added: null },
    });
    expect(unavailableTrayRun.summary.ok).toBe(false);
    expect(unavailableTrayRun.summary.checks.zeroTrayIconsAdded).toBe(false);
  });

  it("fails with a build hint when the executable is missing (injected probe)", async () => {
    await expect(
      runDesktopSmoke({
        exePath: path.join(os.tmpdir(), "phq-missing-executable.exe"),
        probeRunner: async () => probeResult(),
      }),
    ).rejects.toMatchObject({ code: "missing-executable" });
  });

  it("refuses to run without a probe runner unless the visible-window opt-in is set", async () => {
    const saved = process.env.PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW;
    delete process.env.PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW;
    try {
      await expect(
        runDesktopSmoke({
          exePath: makeFakeExe(),
          lintRunner: async () => CLEAN_LINT,
          markupScanner: () => CLEAN_MARKUP,
        }),
      ).rejects.toMatchObject({ code: "visible-window-opt-in-required" });
    } finally {
      if (saved === undefined) {
        delete process.env.PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW;
      } else {
        process.env.PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW = saved;
      }
    }
  });
});

function envWithoutOptIn(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW;
  return env;
}

function envWithOptIn(): NodeJS.ProcessEnv {
  return { ...envWithoutOptIn(), PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW: "1" };
}

describe("smoke CLI", () => {
  it("refuses to run by default (exit 3) without launching anything", () => {
    const result = spawnSync(
      process.execPath,
      [SMOKE_SCRIPT, "--exe", makeFakeExe()],
      { encoding: "utf8", windowsHide: true, env: envWithoutOptIn() },
    );
    expect(result.status).toBe(3);
    expect(result.stderr).toMatch(/visible-window-opt-in-required/);
    expect(result.stderr).toMatch(/PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW/);
  });

  it("exits 2 without launching anything when the executable is missing (opt-in set)", () => {
    const result = spawnSync(
      process.execPath,
      [SMOKE_SCRIPT, "--exe", path.join(os.tmpdir(), "phq-missing-executable.exe")],
      { encoding: "utf8", windowsHide: true, env: envWithOptIn() },
    );
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/build it first/);
  });

  it("rejects unknown arguments (opt-in set)", () => {
    const result = spawnSync(process.execPath, [SMOKE_SCRIPT, "--nope"], {
      encoding: "utf8",
      windowsHide: true,
      env: envWithOptIn(),
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/unknown argument/);
  });
});
