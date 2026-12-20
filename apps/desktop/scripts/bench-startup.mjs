#!/usr/bin/env node
/**
 * M1-07 cold-startup benchmark for the built Personal HQ desktop application.
 *
 * The benchmark starts the already-built release executable once per sample
 * with an isolated synthetic dataset (see `generate-dataset.mjs`), measures the
 * time from process creation until the main window is visible, its message loop
 * answers `WM_NULL`, and the renderer has executed its first host IPC call, and
 * writes a `desktop-bench/v1` JSON report.
 *
 * Safety properties:
 * - no screen capture, input injection, display-mode switch, HUD, or input lock;
 * - only the process this script starts is observed or asked to exit;
 * - if the executable is missing the script prints a build hint and exits
 *   non-zero without building, installing, or writing a report;
 * - a failed probe aborts the run: no report is written, no fake pass.
 *
 * Usage:
 *   node scripts/bench-startup.mjs [--out <file>] [--ref Ref-Dev|Ref-Std]
 *                                  [--samples n] [--exe <path>] [--seed n]
 *                                  [--log-lines n] [--timeout-ms n]
 *                                  [--work-dir <dir>] [--keep-work-dir]
 *                                  [--allow-fewer-than-30]
 */

import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DATASET_SCHEMA,
  DEFAULT_LOG_LINES,
  DEFAULT_SEED,
  generateDataset,
} from "./generate-dataset.mjs";

export const BENCH_SCHEMA = "desktop-bench/v1";
export const REQUIRED_SAMPLE_COUNT = 30;
export const REF_LABELS = ["Ref-Dev", "Ref-Std"];
export const DESKTOP_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
export const REPO_ROOT = path.resolve(DESKTOP_ROOT, "..", "..");
export const DEFAULT_EXE_RELATIVE = "src-tauri/target/release/personal-hq-desktop.exe";
export const EXPECTED_WINDOW_TITLE = "Personal HQ";
export const BUILD_HINT =
  "pnpm --dir apps/desktop install --frozen-lockfile && pnpm --dir apps/desktop run build";
export const PROBE_HELPER = path.join(
  DESKTOP_ROOT,
  "tests",
  "smoke",
  "helpers",
  "win_probe.py",
);
export const EXPECTED_PE = {
  machine: 0x8664,
  magic: 0x20b,
  subsystem: 2,
  dllCharacteristics: 0x8160,
};

const SENSITIVE_PATTERNS = [
  /(?<![A-Za-z0-9])[A-Za-z]:[\\/]/,
  /\/Users\//i,
  /\/home\//i,
  /\b(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/,
  /\b[A-Za-z0-9._%+-]+@(?:qq|gmail|hotmail|outlook|163|126)\.com\b/i,
];

export class BenchError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BenchError";
    this.code = code;
  }
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

/** Median (mean of two middle values) and nearest-rank p95, plus bounds. */
export function computeStats(values) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error("computeStats requires at least one sample");
  }
  for (const value of values) {
    if (!Number.isFinite(value)) {
      throw new Error("computeStats requires finite numbers");
    }
  }
  const sorted = [...values].sort((left, right) => left - right);
  const count = sorted.length;
  const middle = Math.floor(count / 2);
  const median =
    count % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  const p95Index = Math.min(count - 1, Math.max(0, Math.ceil(0.95 * count) - 1));
  const sum = sorted.reduce((total, value) => total + value, 0);
  return {
    count,
    minMs: round3(sorted[0]),
    maxMs: round3(sorted[count - 1]),
    medianMs: round3(median),
    p95Ms: round3(sorted[p95Index]),
    meanMs: round3(sum / count),
    p95Method: "nearest-rank",
  };
}

/** Names of patterns that would leak personal or machine-private data. */
export function findSensitiveStrings(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return SENSITIVE_PATTERNS.filter((pattern) => pattern.test(text)).map(
    (pattern) => pattern.source,
  );
}

export function readPeHeader(exePath) {
  const handle = openSync(exePath, "r");
  try {
    const dos = Buffer.alloc(0x40);
    readSync(handle, dos, 0, dos.length, 0);
    if (dos.subarray(0, 2).toString("latin1") !== "MZ") {
      throw new Error("missing MZ header");
    }
    const peOffset = dos.readUInt32LE(0x3c);
    const coff = Buffer.alloc(24);
    readSync(handle, coff, 0, coff.length, peOffset);
    if (coff.subarray(0, 4).toString("latin1") !== "PE\0\0") {
      throw new Error("missing PE signature");
    }
    const machine = coff.readUInt16LE(4);
    const optionalSize = coff.readUInt16LE(20);
    if (optionalSize < 70) {
      throw new Error("optional header is too short");
    }
    const optional = Buffer.alloc(optionalSize);
    readSync(handle, optional, 0, optionalSize, peOffset + 24);
    return {
      size: statSync(exePath).size,
      machine,
      magic: optional.readUInt16LE(0),
      subsystem: optional.readUInt16LE(68),
      dllCharacteristics: optional.readUInt16LE(70),
    };
  } finally {
    closeSync(handle);
  }
}

/**
 * Validate a `desktop-bench/v1` report. Returns `{ ok, errors }` and never
 * throws for malformed input so tests and callers can report every problem.
 */
export function validateBenchReport(report, options = {}) {
  const minimumSamples = options.minimumSamples ?? REQUIRED_SAMPLE_COUNT;
  const errors = [];
  const fail = (message) => errors.push(message);
  if (report === null || typeof report !== "object" || Array.isArray(report)) {
    return { ok: false, errors: ["report must be an object"] };
  }
  if (report.schema !== BENCH_SCHEMA) {
    fail(`schema must be ${BENCH_SCHEMA}`);
  }
  if (!REF_LABELS.includes(report.ref)) {
    fail(`ref must be one of ${REF_LABELS.join(", ")}`);
  }
  if (typeof report.generatedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(report.generatedAt)) {
    fail("generatedAt must be an ISO-8601 timestamp");
  }
  if (report.requiredSampleCount !== REQUIRED_SAMPLE_COUNT) {
    fail(`requiredSampleCount must be ${REQUIRED_SAMPLE_COUNT}`);
  }
  if (!Number.isInteger(report.sampleCount) || report.sampleCount < 1) {
    fail("sampleCount must be a positive integer");
  }
  if (report.sampleCount < minimumSamples) {
    fail(`sampleCount must be at least ${minimumSamples}`);
  }
  if (!Array.isArray(report.samples) || report.samples.length !== report.sampleCount) {
    fail("samples must be an array whose length equals sampleCount");
  }
  const samples = Array.isArray(report.samples) ? report.samples : [];
  samples.forEach((sample, index) => {
    if (sample === null || typeof sample !== "object") {
      fail(`samples[${index}] must be an object`);
      return;
    }
    if (sample.index !== index + 1) {
      fail(`samples[${index}].index must be ${index + 1}`);
    }
    if (!Number.isFinite(sample.startupMs) || sample.startupMs <= 0) {
      fail(`samples[${index}].startupMs must be a positive number`);
    }
    if (!Number.isFinite(sample.windowReadyMs) || sample.windowReadyMs <= 0) {
      fail(`samples[${index}].windowReadyMs must be a positive number`);
    }
    if (!Number.isFinite(sample.rendererIpcReadyMs) || sample.rendererIpcReadyMs <= 0) {
      fail(`samples[${index}].rendererIpcReadyMs must be a positive number`);
    }
    if (
      Number.isFinite(sample.startupMs) &&
      Number.isFinite(sample.windowReadyMs) &&
      sample.startupMs < sample.windowReadyMs
    ) {
      fail(`samples[${index}].startupMs must be >= windowReadyMs`);
    }
    if (sample.readyWindowTitle !== EXPECTED_WINDOW_TITLE) {
      fail(`samples[${index}].readyWindowTitle must be ${EXPECTED_WINDOW_TITLE}`);
    }
    if (sample.processAliveAtReady !== true) {
      fail(`samples[${index}].processAliveAtReady must be true`);
    }
    if (sample.cleanExit !== true || sample.exitCode !== 0) {
      fail(`samples[${index}] must exit cleanly with code 0`);
    }
    if (sample.consoleWindows !== 0 || sample.unexpectedVisibleWindows !== 0) {
      fail(`samples[${index}] must observe zero console or unexpected windows`);
    }
    if (sample.consoleChildProcesses !== 0) {
      fail(`samples[${index}] must observe zero console child processes`);
    }
    if (sample.leftoverDescendants !== 0) {
      fail(`samples[${index}] must leave zero descendant processes`);
    }
    if (!Array.isArray(sample.descendantProcesses)) {
      fail(`samples[${index}].descendantProcesses must be an array`);
    }
  });

  const stats = report.stats;
  if (stats === null || typeof stats !== "object") {
    fail("stats must be an object");
  } else if (samples.every((sample) => Number.isFinite(sample?.startupMs))) {
    const expected = computeStats(samples.map((sample) => sample.startupMs));
    for (const key of ["count", "minMs", "maxMs", "medianMs", "p95Ms", "meanMs"]) {
      if (typeof stats[key] !== "number" || Math.abs(stats[key] - expected[key]) > 1e-6) {
        fail(`stats.${key} must equal the recomputed value`);
      }
    }
    if (stats.p95Method !== "nearest-rank") {
      fail("stats.p95Method must be nearest-rank");
    }
  }

  if (
    report.meetsRequiredSampleCount !==
    (report.sampleCount >= REQUIRED_SAMPLE_COUNT)
  ) {
    fail("meetsRequiredSampleCount must reflect sampleCount");
  }

  const git = report.git;
  if (git === null || typeof git !== "object") {
    fail("git must be an object");
  } else {
    if (typeof git.head !== "string" || !/^[0-9a-f]{40}$/.test(git.head)) {
      fail("git.head must be a 40-character commit sha");
    }
    if (typeof git.branch !== "string" || git.branch.length === 0) {
      fail("git.branch must be a non-empty string");
    }
    if (typeof git.dirty !== "boolean") {
      fail("git.dirty must be a boolean");
    }
  }

  if (typeof report.command !== "string" || report.command.trim() === "") {
    fail("command must be a non-empty string");
  }

  const environment = report.environment;
  if (environment === null || typeof environment !== "object") {
    fail("environment must be an object");
  } else {
    if (environment.os !== "windows") {
      fail("environment.os must be windows");
    }
    for (const key of ["osVersion", "arch", "node"]) {
      if (typeof environment[key] !== "string" || environment[key] === "") {
        fail(`environment.${key} must be a non-empty string`);
      }
    }
    const cpu = environment.cpu;
    if (cpu === null || typeof cpu !== "object") {
      fail("environment.cpu must be an object");
    } else {
      if (typeof cpu.model !== "string" || cpu.model === "") {
        fail("environment.cpu.model must be a non-empty string");
      }
      if (!Number.isInteger(cpu.logicalCores) || cpu.logicalCores < 1) {
        fail("environment.cpu.logicalCores must be a positive integer");
      }
    }
    if (!Number.isFinite(environment.memoryGiB) || environment.memoryGiB <= 0) {
      fail("environment.memoryGiB must be a positive number");
    }
  }

  const app = report.app;
  if (app === null || typeof app !== "object") {
    fail("app must be an object");
  } else {
    if (typeof app.exeName !== "string" || app.exeName === "") {
      fail("app.exeName must be a non-empty string");
    }
    if (!Number.isInteger(app.sizeBytes) || app.sizeBytes <= 0) {
      fail("app.sizeBytes must be a positive integer");
    }
    const pe = app.pe;
    if (pe === null || typeof pe !== "object") {
      fail("app.pe must be an object");
    } else if (pe.subsystem !== EXPECTED_PE.subsystem) {
      fail("app.pe.subsystem must be 2 (Windows GUI)");
    }
  }

  const signal = report.signal;
  if (signal === null || typeof signal !== "object") {
    fail("signal must be an object");
  } else {
    for (const key of ["name", "description", "measurementStart", "measurementEnd"]) {
      if (typeof signal[key] !== "string" || signal[key].trim() === "") {
        fail(`signal.${key} must be a non-empty string`);
      }
    }
    if (
      !Array.isArray(signal.limitations) ||
      signal.limitations.length === 0 ||
      signal.limitations.some((item) => typeof item !== "string" || item.trim() === "")
    ) {
      fail("signal.limitations must be a non-empty array of strings");
    }
  }

  const dataset = report.dataset;
  if (dataset === null || typeof dataset !== "object") {
    fail("dataset must be an object");
  } else {
    if (dataset.schema !== DATASET_SCHEMA) {
      fail(`dataset.schema must be ${DATASET_SCHEMA}`);
    }
    if (!Number.isInteger(dataset.seed)) {
      fail("dataset.seed must be an integer");
    }
    if (typeof dataset.manifestSha256 !== "string" || !/^[0-9a-f]{64}$/.test(dataset.manifestSha256)) {
      fail("dataset.manifestSha256 must be a sha256 hex digest");
    }
  }

  const zeroPopup = report.zeroPopup;
  if (zeroPopup === null || typeof zeroPopup !== "object") {
    fail("zeroPopup must be an object");
  } else {
    if (zeroPopup.peSubsystem !== EXPECTED_PE.subsystem) {
      fail("zeroPopup.peSubsystem must be 2 (Windows GUI)");
    }
    for (const key of [
      "consoleWindowsObserved",
      "unexpectedVisibleWindowsObserved",
      "consoleChildProcessesObserved",
      "leftoverDescendantsAfterExit",
    ]) {
      if (zeroPopup[key] !== 0) {
        fail(`zeroPopup.${key} must be 0`);
      }
    }
    if (zeroPopup.cleanExitSamples !== report.sampleCount) {
      fail("zeroPopup.cleanExitSamples must equal sampleCount");
    }
    if (!Array.isArray(zeroPopup.descendantProcessNames)) {
      fail("zeroPopup.descendantProcessNames must be an array");
    }
  }

  for (const pattern of findSensitiveStrings(report)) {
    fail(`report must not contain sensitive pattern ${pattern}`);
  }
  return { ok: errors.length === 0, errors };
}

function readGitInfo(repoRoot) {
  const git = (args) =>
    execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      windowsHide: true,
    }).trim();
  return {
    head: git(["rev-parse", "HEAD"]),
    branch: git(["rev-parse", "--abbrev-ref", "HEAD"]),
    dirty: git(["status", "--porcelain"]).length > 0,
  };
}

function machineEnvironment() {
  const cpus = os.cpus();
  return {
    os: os.platform() === "win32" ? "windows" : os.platform(),
    osVersion: os.release(),
    arch: os.arch(),
    node: process.version,
    cpu: {
      model: (cpus[0]?.model ?? "unknown").trim(),
      logicalCores: cpus.length,
    },
    memoryGiB: round3(os.totalmem() / 1024 ** 3),
  };
}

/** Default probe: one hidden Python child per sample, JSON over stdio. */
export function createProbeRunner(options = {}) {
  const pythonPath = options.pythonPath ?? "python";
  const helperPath = options.helperPath ?? PROBE_HELPER;
  const graceMs = options.graceMs ?? 20000;
  return async function runProbe(config) {
    const payload = JSON.stringify(config);
    const budget = (config.timeoutMs ?? 20000) + graceMs;
    return await new Promise((resolve, reject) => {
      const child = spawn(pythonPath, ["-I", "-B", helperPath, "launch"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill();
        reject(new BenchError("probe-timeout", `probe helper exceeded ${budget}ms`));
      }, budget);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(new BenchError("probe-spawn-failed", error.message));
      });
      child.on("close", () => {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(
            new BenchError(
              "probe-output-invalid",
              stderr.trim() || stdout.slice(0, 400) || "probe produced no JSON",
            ),
          );
        }
      });
      child.stdin.end(payload);
    });
  };
}

function assertProbeResult(result, index) {
  const label = `sample ${index}`;
  if (result === null || typeof result !== "object") {
    throw new BenchError("probe-failed", `${label}: probe returned no object`);
  }
  if (result.ok !== true) {
    throw new BenchError(
      "probe-failed",
      `${label}: ${result.error ?? "probe reported failure"}`,
    );
  }
  const window = result.window;
  if (window === null || typeof window !== "object" || window.visible !== true) {
    throw new BenchError("probe-failed", `${label}: main window was not visible`);
  }
  if (window.title !== EXPECTED_WINDOW_TITLE) {
    throw new BenchError("probe-failed", `${label}: unexpected window title`);
  }
  if (result.processAliveAtReady !== true) {
    throw new BenchError("probe-failed", `${label}: process was not alive at ready`);
  }
  for (const key of ["startupMs", "windowReadyMs", "rendererIpcReadyMs"]) {
    if (!Number.isFinite(result[key]) || result[key] <= 0) {
      throw new BenchError("probe-failed", `${label}: ${key} is not a positive number`);
    }
  }
  const shutdown = result.shutdown;
  if (
    shutdown === null ||
    typeof shutdown !== "object" ||
    shutdown.cleanExit !== true ||
    shutdown.exitCode !== 0
  ) {
    throw new BenchError(
      "probe-failed",
      `${label}: process did not exit cleanly (${JSON.stringify(shutdown ?? null)})`,
    );
  }
  const tree = result.processTree ?? {};
  if (!Array.isArray(result.consoleWindows) || result.consoleWindows.length > 0) {
    throw new BenchError("probe-failed", `${label}: console window observed`);
  }
  if (
    !Array.isArray(result.unexpectedVisibleWindows) ||
    result.unexpectedVisibleWindows.length > 0
  ) {
    throw new BenchError("probe-failed", `${label}: unexpected visible window observed`);
  }
  if (
    !Array.isArray(tree.consoleChildProcesses) ||
    tree.consoleChildProcesses.length > 0
  ) {
    throw new BenchError("probe-failed", `${label}: console child process observed`);
  }
  if (
    !Array.isArray(result.leftoverDescendants) ||
    result.leftoverDescendants.length > 0
  ) {
    throw new BenchError("probe-failed", `${label}: descendant processes left behind`);
  }
}

function relativeOrBaseName(target) {
  const relative = path.relative(REPO_ROOT, target);
  if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) {
    return relative.split(path.sep).join("/");
  }
  return path.basename(target);
}

/**
 * Run the cold-startup benchmark. Returns `{ report, outPath }` on success and
 * throws `BenchError` otherwise; no report file is written on failure.
 */
export async function runBench(options = {}) {
  const exePath = path.resolve(options.exePath ?? path.join(DESKTOP_ROOT, DEFAULT_EXE_RELATIVE));
  const samples = options.samples ?? REQUIRED_SAMPLE_COUNT;
  const ref = options.ref ?? "Ref-Dev";
  const seed = options.seed ?? DEFAULT_SEED;
  const logLines = options.logLines ?? DEFAULT_LOG_LINES;
  const timeoutMs = options.timeoutMs ?? 20000;
  const allowFewer = options.allowFewerThanRequired === true;
  const keepWorkDir = options.keepWorkDir === true;
  const probeRunner = options.probeRunner ?? createProbeRunner();
  const readPe = options.readPe ?? readPeHeader;
  let gitInfo = options.gitInfo;
  if (gitInfo === undefined) {
    try {
      gitInfo = readGitInfo(REPO_ROOT);
    } catch (error) {
      throw new BenchError(
        "git-unavailable",
        `cannot read git metadata: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const environment = options.environment ?? machineEnvironment();
  const now = options.now ?? (() => new Date());

  if (!Number.isInteger(samples) || samples < 1) {
    throw new BenchError("invalid-arguments", "samples must be a positive integer");
  }
  if (!REF_LABELS.includes(ref)) {
    throw new BenchError("invalid-arguments", `ref must be one of ${REF_LABELS.join(", ")}`);
  }
  if (samples < REQUIRED_SAMPLE_COUNT && !allowFewer) {
    throw new BenchError(
      "invalid-arguments",
      `samples must be at least ${REQUIRED_SAMPLE_COUNT} (pass --allow-fewer-than-30 only for harness tests)`,
    );
  }
  if (!existsSync(exePath)) {
    throw new BenchError(
      "missing-executable",
      `missing built release executable: ${relativeOrBaseName(exePath)}; build it first with: ${BUILD_HINT}`,
    );
  }

  const pe = readPe(exePath);
  if (pe.subsystem !== EXPECTED_PE.subsystem) {
    throw new BenchError(
      "non-gui-binary",
      `executable is not a Windows GUI-subsystem binary (subsystem=${pe.subsystem})`,
    );
  }

  const createdWorkDir = options.workDir === undefined;
  const workDir =
    options.workDir ??
    mkdtempSync(path.join(os.tmpdir(), "personal-hq-m1-07-bench-"));
  try {
    const datasetDir = path.join(workDir, "dataset");
    const dataset = generateDataset({ outDir: datasetDir, seed, logLines });
    const sampleRecords = [];
    for (let index = 1; index <= samples; index += 1) {
      const sampleDir = path.join(workDir, `sample-${String(index).padStart(3, "0")}`);
      mkdirSync(sampleDir, { recursive: true });
      const result = await probeRunner({
        exe: exePath,
        cwd: path.dirname(exePath),
        env: {
          DESKTOP_HOME: path.join(datasetDir, "desktop-home"),
          PA_HOME: path.join(datasetDir, "pa-home"),
          WEBVIEW2_USER_DATA_FOLDER: path.join(sampleDir, "webview2"),
          ...(options.envOverrides ?? {}),
        },
        expectedTitle: EXPECTED_WINDOW_TITLE,
        timeoutMs,
      });
      assertProbeResult(result, index);
      const tree = result.processTree ?? {};
      sampleRecords.push({
        index,
        startupMs: result.startupMs,
        windowReadyMs: result.windowReadyMs,
        rendererIpcReadyMs: result.rendererIpcReadyMs,
        readyWindowTitle: result.window.title,
        readyWindowClass: result.window.className,
        processAliveAtReady: result.processAliveAtReady,
        descendantProcesses: Array.isArray(tree.descendantNames)
          ? tree.descendantNames
          : [],
        consoleWindows: result.consoleWindows.length,
        unexpectedVisibleWindows: result.unexpectedVisibleWindows.length,
        consoleChildProcesses: Array.isArray(tree.consoleChildProcesses)
          ? tree.consoleChildProcesses.length
          : 0,
        cleanExit: result.shutdown.cleanExit,
        exitCode: result.shutdown.exitCode,
        leftoverDescendants: result.leftoverDescendants.length,
      });
    }

    const descendantNames = [
      ...new Set(sampleRecords.flatMap((sample) => sample.descendantProcesses)),
    ].sort();
    const report = {
      schema: BENCH_SCHEMA,
      ref,
      generatedAt: now().toISOString(),
      requiredSampleCount: REQUIRED_SAMPLE_COUNT,
      sampleCount: sampleRecords.length,
      meetsRequiredSampleCount: sampleRecords.length >= REQUIRED_SAMPLE_COUNT,
      command:
        options.commandLine ??
        `node apps/desktop/scripts/bench-startup.mjs --ref ${ref} --samples ${samples}`,
      git: gitInfo,
      environment,
      app: {
        exeName: path.basename(exePath),
        sizeBytes: pe.size,
        pe: {
          machine: pe.machine,
          magic: pe.magic,
          subsystem: pe.subsystem,
          dllCharacteristics: pe.dllCharacteristics,
        },
      },
      signal: {
        name: "window-visible-responsive-and-renderer-ipc",
        description:
          "Time from process creation until the main window is visible, answers a read-only WM_NULL ping, and the renderer has executed its first host IPC call (observed as a node.exe descendant spawned by the host read-only PA adapter).",
        measurementStart: "immediately before CreateProcess of the release executable",
        measurementEnd:
          "main window visible and responsive AND first node.exe descendant observed",
        pollIntervalMs: 3,
        limitations: [
          "OS file cache and WebView2 component cache are not dropped, so this is a cold-process start, not a cold-boot start.",
          "The renderer-IPC signal depends on the current renderer mount behavior (PA read-only IPC on mount) and on Node being discoverable on PATH.",
          "It does not measure first meaningful paint, layout, frame pacing, or IPC payload latency.",
          "Each sample creates a fresh WebView2 user-data folder, so first-run profile initialization is included.",
          "Polling adds up to one poll interval of latency to every sample.",
        ],
      },
      dataset: {
        schema: DATASET_SCHEMA,
        seed: dataset.manifest.seed,
        counts: dataset.manifest.counts,
        manifestSha256: dataset.manifestSha256,
      },
      samples: sampleRecords,
      stats: computeStats(sampleRecords.map((sample) => sample.startupMs)),
      zeroPopup: {
        peSubsystem: pe.subsystem,
        consoleWindowsObserved: 0,
        unexpectedVisibleWindowsObserved: 0,
        consoleChildProcessesObserved: 0,
        leftoverDescendantsAfterExit: 0,
        cleanExitSamples: sampleRecords.length,
        descendantProcessNames: descendantNames,
      },
    };

    const validation = validateBenchReport(report, {
      minimumSamples: allowFewer ? 1 : REQUIRED_SAMPLE_COUNT,
    });
    if (!validation.ok) {
      throw new BenchError(
        "invalid-report",
        `generated report failed validation: ${validation.errors.join("; ")}`,
      );
    }

    const outPath = path.resolve(
      options.outPath ??
        path.join(
          os.tmpdir(),
          `desktop-bench-${report.generatedAt.replace(/[:.]/g, "-")}.json`,
        ),
    );
    mkdirSync(path.dirname(outPath), { recursive: true });
    const tempPath = `${outPath}.tmp-${process.pid}`;
    writeFileSync(tempPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    renameSync(tempPath, outPath);
    return { report, outPath };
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
      case "--ref":
        options.ref = value;
        index += 1;
        break;
      case "--samples":
        options.samples = Number.parseInt(value ?? "", 10);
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
      case "--allow-fewer-than-30":
        options.allowFewerThanRequired = true;
        break;
      default:
        throw new BenchError("invalid-arguments", `unknown argument: ${arg}`);
    }
  }
  return options;
}

function buildCommandLine(options) {
  const parts = ["node", "apps/desktop/scripts/bench-startup.mjs"];
  if (options.exePath !== undefined) {
    parts.push("--exe", relativeOrBaseName(path.resolve(options.exePath)));
  }
  parts.push("--ref", options.ref ?? "Ref-Dev");
  parts.push("--samples", String(options.samples ?? REQUIRED_SAMPLE_COUNT));
  if (options.seed !== undefined) {
    parts.push("--seed", String(options.seed));
  }
  if (options.logLines !== undefined) {
    parts.push("--log-lines", String(options.logLines));
  }
  if (options.timeoutMs !== undefined) {
    parts.push("--timeout-ms", String(options.timeoutMs));
  }
  return parts.join(" ");
}

async function main(argv) {
  const options = parseArgs(argv);
  const { report, outPath } = await runBench({
    ...options,
    commandLine: buildCommandLine(options),
  });
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        schema: report.schema,
        ref: report.ref,
        sampleCount: report.sampleCount,
        medianMs: report.stats.medianMs,
        p95Ms: report.stats.p95Ms,
        minMs: report.stats.minMs,
        maxMs: report.stats.maxMs,
        outPath,
      },
      null,
      2,
    )}\n`,
  );
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  main(process.argv.slice(2)).catch((error) => {
    const code = error instanceof BenchError ? error.code : "unexpected";
    process.stderr.write(`bench-startup failed (${code}): ${error.message}\n`);
    process.exitCode =
      code === "missing-executable" || code === "invalid-arguments" ? 2 : 1;
  });
}
