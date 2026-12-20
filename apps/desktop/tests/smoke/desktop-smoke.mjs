/**
 * M1-07 read-only end-to-end smoke for the built Personal HQ desktop app.
 *
 * The smoke harness launches the already-built release executable with an
 * isolated synthetic dataset (existing `DESKTOP_HOME` / `PA_HOME` isolation
 * environment variables plus a per-run WebView2 user-data folder), observes it
 * read-only through OS process/window/PE inspection, asks the app's own GUI
 * thread to exit, and verifies:
 * - GUI-subsystem PE header (no console window allocation);
 * - app window created and responsive to a read-only WM_NULL ping; renderer
 *   executed its first host IPC (visibility is recorded as evidence only);
 * - zero console windows, zero unexpected visible windows, zero console child
 *   processes (process-tree evidence included);
 * - clean exit with code 0 and zero leftover descendant processes;
 * - renderer constraints via the existing ESLint rules (no direct loopback
 *   fetch/WebSocket/EventSource, no `dangerouslySetInnerHTML`).
 *
 * Visibility disclosure (host safety):
 * - the current desktop host always creates a visible main window and
 *   registers a tray icon on the user's desktop, so this script REFUSES to run
 *   by default (exit code 3, no process is created);
 * - an opt-in run requires `PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW=1` (or
 *   `true`/`yes`/`on`) in the environment, which will show a visible
 *   `Personal HQ` window and a tray icon on the desktop while the smoke runs;
 * - `--require-windowless` additionally requires zero visible app windows and
 *   zero tray icons added (fail-closed when the tray check is unavailable;
 *   expected to fail on this host).
 *
 * It never captures the screen, injects input, changes display modes, builds
 * or installs anything, or modifies the default GUI behavior.
 *
 * Usage:
 *   PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW=1 node tests/smoke/desktop-smoke.mjs
 *                                      [--out <file>] [--exe <path>]
 *                                      [--seed n] [--log-lines n]
 *                                      [--timeout-ms n] [--work-dir <dir>]
 *                                      [--keep-work-dir] [--require-windowless]
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  BUILD_HINT,
  DEFAULT_EXE_RELATIVE,
  DESKTOP_ROOT,
  EXPECTED_PE,
  EXPECTED_WINDOW_TITLE,
  VISIBLE_WINDOW_OPT_IN_ENV,
  VISIBLE_WINDOW_OPT_IN_HINT,
  createProbeRunner,
  readPeHeader,
  visibleWindowOptInAllowed,
} from "../../scripts/bench-startup.mjs";
import {
  DATASET_SCHEMA,
  DEFAULT_LOG_LINES,
  DEFAULT_SEED,
  generateDataset,
} from "../../scripts/generate-dataset.mjs";

export class SmokeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SmokeError";
    this.code = code;
  }
}

export const SMOKE_SCHEMA = "desktop-smoke/v1";

function listSourceFiles(root) {
  const files = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else if (/\.(?:ts|tsx)$/.test(entry.name)) {
        files.push(full);
      }
    }
  };
  visit(root);
  return files.sort();
}

/**
 * Raw substring scan for `dangerouslySetInnerHTML` in renderer sources.
 *
 * `src/test` holds the ESLint rule self-tests, whose fixtures deliberately
 * contain the forbidden pattern as source text (never as a real JSX attribute,
 * which is why ESLint reports zero `no-restricted-syntax` messages). Those
 * paths are excluded here and reported as `excluded` so the exclusion is
 * visible in the evidence instead of hidden.
 */
function scanRendererMarkup(desktopRoot) {
  const sourceRoot = path.join(desktopRoot, "src");
  const excludedDirectory = "src/test";
  let occurrences = 0;
  const files = [];
  const excluded = [];
  for (const file of listSourceFiles(sourceRoot)) {
    const relative = path.relative(desktopRoot, file).split(path.sep).join("/");
    const content = readFileSync(file, "utf8");
    if (!content.includes("dangerouslySetInnerHTML")) {
      continue;
    }
    if (relative.startsWith(`${excludedDirectory}/`)) {
      excluded.push(relative);
      continue;
    }
    occurrences += content.split("dangerouslySetInnerHTML").length - 1;
    files.push(relative);
  }
  return { occurrences, files, excluded };
}

async function defaultLintRunner(desktopRoot) {
  const { ESLint } = await import("eslint");
  const eslint = new ESLint({ cwd: desktopRoot });
  const results = await eslint.lintFiles(["src/**/*.{ts,tsx}"]);
  let errorCount = 0;
  let restrictedSyntaxMessages = 0;
  const restrictedFiles = new Set();
  for (const result of results) {
    errorCount += result.errorCount;
    for (const message of result.messages) {
      if (message.ruleId === "no-restricted-syntax") {
        restrictedSyntaxMessages += 1;
        restrictedFiles.add(
          path.relative(desktopRoot, result.filePath).split(path.sep).join("/"),
        );
      }
    }
  }
  return {
    errorCount,
    restrictedSyntaxMessages,
    restrictedFiles: [...restrictedFiles].sort(),
  };
}

/**
 * Run the read-only desktop smoke. Returns a JSON-serializable summary and
 * throws `SmokeError` when the executable is missing or arguments are invalid.
 * Probe/lint assertion failures are returned in the summary (`ok: false`).
 */
export async function runDesktopSmoke(options = {}) {
  const usesDefaultProbe = options.probeRunner === undefined;
  if (usesDefaultProbe && !visibleWindowOptInAllowed(options.allowVisibleWindow)) {
    throw new SmokeError("visible-window-opt-in-required", VISIBLE_WINDOW_OPT_IN_HINT);
  }
  const exePath = path.resolve(
    options.exePath ?? path.join(DESKTOP_ROOT, DEFAULT_EXE_RELATIVE),
  );
  const seed = options.seed ?? DEFAULT_SEED;
  const logLines = options.logLines ?? DEFAULT_LOG_LINES;
  const timeoutMs = options.timeoutMs ?? 20000;
  const requireWindowless = options.requireWindowless === true;
  const probeRunner =
    options.probeRunner ??
    createProbeRunner({ allowVisibleWindow: options.allowVisibleWindow });
  const readPe = options.readPe ?? readPeHeader;
  const lintRunner = options.lintRunner ?? defaultLintRunner;
  const markupScanner = options.markupScanner ?? scanRendererMarkup;
  const keepWorkDir = options.keepWorkDir === true;

  if (!existsSync(exePath)) {
    throw new SmokeError(
      "missing-executable",
      `missing built release executable; build it first with: ${BUILD_HINT}`,
    );
  }
  const pe = readPe(exePath);
  const exeSha256 =
    options.exeSha256 ??
    createHash("sha256").update(readFileSync(exePath)).digest("hex");
  const peGuiSubsystem =
    pe.machine === EXPECTED_PE.machine &&
    pe.magic === EXPECTED_PE.magic &&
    pe.subsystem === EXPECTED_PE.subsystem &&
    pe.dllCharacteristics === EXPECTED_PE.dllCharacteristics;

  const createdWorkDir = options.workDir === undefined;
  const workDir =
    options.workDir ??
    mkdtempSync(path.join(os.tmpdir(), "personal-hq-m1-07-smoke-"));
  try {
    const datasetDir = path.join(workDir, "dataset");
    const dataset = generateDataset({ outDir: datasetDir, seed, logLines });
    const probe = await probeRunner({
      exe: exePath,
      cwd: path.dirname(exePath),
      env: {
        DESKTOP_HOME: path.join(datasetDir, "desktop-home"),
        PA_HOME: path.join(datasetDir, "pa-home"),
        WEBVIEW2_USER_DATA_FOLDER: path.join(workDir, "webview2"),
      },
      expectedTitle: EXPECTED_WINDOW_TITLE,
      timeoutMs,
    });
    const rendererLint = await lintRunner(DESKTOP_ROOT);
    const markup = markupScanner(DESKTOP_ROOT);

    const tree = probe.processTree ?? {};
    const tray = probe.tray ?? { available: false, added: null };
    const visibleAppWindows = Array.isArray(probe.visibleAppWindows)
      ? probe.visibleAppWindows
      : [];
    const newVisibleWindows = Array.isArray(probe.newVisibleWindows)
      ? probe.newVisibleWindows
      : [];
    const checks = {
      peGuiSubsystem,
      rendererIpcObserved:
        Number.isFinite(probe.rendererIpcReadyMs) &&
        Array.isArray(probe.rendererIpcProcesses) &&
        probe.rendererIpcProcesses.length > 0,
      processAliveAtReady: probe.processAliveAtReady === true,
      appWindowCreatedAndResponsive:
        probe.window !== null &&
        typeof probe.window === "object" &&
        probe.window.title === EXPECTED_WINDOW_TITLE &&
        probe.windowResponsive === true,
      zeroConsoleWindows:
        Array.isArray(probe.consoleWindows) && probe.consoleWindows.length === 0,
      zeroUnexpectedVisibleWindows:
        Array.isArray(probe.unexpectedVisibleWindows) &&
        probe.unexpectedVisibleWindows.length === 0,
      zeroConsoleChildProcesses:
        Array.isArray(tree.consoleChildProcesses) &&
        tree.consoleChildProcesses.length === 0,
      cleanExit:
        probe.shutdown?.cleanExit === true && probe.shutdown?.exitCode === 0,
      zeroLeftoverDescendants:
        Array.isArray(probe.leftoverDescendants) &&
        probe.leftoverDescendants.length === 0,
      rendererLintClean: rendererLint.errorCount === 0,
      rendererNoRestrictedNetworkOrMarkup:
        rendererLint.restrictedSyntaxMessages === 0 && markup.occurrences === 0,
    };
    if (requireWindowless) {
      checks.zeroVisibleAppWindows =
        visibleAppWindows.length === 0 && probe.window?.visible !== true;
      checks.zeroTrayIconsAdded =
        tray.available === true && tray.added === 0;
    }
    const ok = probe.ok === true && Object.values(checks).every(Boolean);
    const summary = {
      schema: SMOKE_SCHEMA,
      ok,
      generatedAt: new Date().toISOString(),
      exeName: path.basename(exePath),
      exeSha256,
      requireWindowless,
      userVisibleArtifacts: {
        optInEnvVar: VISIBLE_WINDOW_OPT_IN_ENV,
        visibleAppWindows: visibleAppWindows.length,
        newVisibleWindows: newVisibleWindows.length,
        trayCheckAvailable: tray.available === true,
        trayIconsAdded: Number.isInteger(tray.added) ? tray.added : null,
      },
      pe: {
        sizeBytes: pe.size,
        machine: pe.machine,
        magic: pe.magic,
        subsystem: pe.subsystem,
        dllCharacteristics: pe.dllCharacteristics,
      },
      dataset: {
        schema: DATASET_SCHEMA,
        seed: dataset.manifest.seed,
        counts: dataset.manifest.counts,
        manifestSha256: dataset.manifestSha256,
      },
      startupMs: probe.startupMs ?? null,
      windowReadyMs: probe.windowReadyMs ?? null,
      rendererIpcReadyMs: probe.rendererIpcReadyMs ?? null,
      window: probe.window ?? null,
      windowResponsive: probe.windowResponsive === true,
      visibleTopLevelWindows: probe.visibleTopLevelWindows ?? [],
      visibleAppWindows,
      newVisibleWindows,
      consoleWindows: probe.consoleWindows ?? [],
      unexpectedVisibleWindows: probe.unexpectedVisibleWindows ?? [],
      tray,
      postExitNewProcesses: probe.postExitNewProcesses ?? [],
      processTree: {
        root: tree.root ?? null,
        descendantNames: tree.descendantNames ?? [],
        descendants: tree.descendants ?? [],
        consoleChildProcesses: tree.consoleChildProcesses ?? [],
      },
      shutdown: probe.shutdown ?? null,
      leftoverDescendants: probe.leftoverDescendants ?? [],
      renderer: {
        errorCount: rendererLint.errorCount,
        restrictedSyntaxMessages: rendererLint.restrictedSyntaxMessages,
        restrictedFiles: rendererLint.restrictedFiles,
        dangerousSetInnerHtmlOccurrences: markup.occurrences,
        dangerousSetInnerHtmlFiles: markup.files,
        dangerousSetInnerHtmlScanExcluded: markup.excluded ?? [],
      },
      checks,
      error: probe.error ?? null,
    };
    if (options.outPath !== undefined) {
      const outPath = path.resolve(options.outPath);
      mkdirSync(path.dirname(outPath), { recursive: true });
      const tempPath = `${outPath}.tmp-${process.pid}`;
      writeFileSync(tempPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
      renameSync(tempPath, outPath);
    }
    return summary;
  } finally {
    if (createdWorkDir && !keepWorkDir) {
      rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = argv[index + 1];
    switch (arg) {
      case "--out":
        options.outPath = value;
        index += 1;
        break;
      case "--exe":
        options.exePath = value;
        index += 1;
        break;
      case "--seed":
        options.seed = Number.parseInt(value ?? "", 10);
        index += 1;
        break;
      case "--log-lines":
        options.logLines = Number.parseInt(value ?? "", 10);
        index += 1;
        break;
      case "--timeout-ms":
        options.timeoutMs = Number.parseInt(value ?? "", 10);
        index += 1;
        break;
      case "--work-dir":
        options.workDir = value;
        index += 1;
        break;
      case "--keep-work-dir":
        options.keepWorkDir = true;
        break;
      case "--require-windowless":
        options.requireWindowless = true;
        break;
      default:
        throw new SmokeError("invalid-arguments", `unknown argument: ${arg}`);
    }
  }
  return options;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  try {
    const summary = await runDesktopSmoke(parseArgs(process.argv.slice(2)));
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    process.exitCode = summary.ok ? 0 : 1;
  } catch (error) {
    const code = error instanceof SmokeError ? error.code : "unexpected";
    process.stderr.write(`desktop-smoke failed (${code}): ${error.message}\n`);
    if (code === "visible-window-opt-in-required") {
      process.exitCode = 3;
    } else if (code === "missing-executable" || code === "invalid-arguments") {
      process.exitCode = 2;
    } else {
      process.exitCode = 1;
    }
  }
}
