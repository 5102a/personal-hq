/**
 * M2-05 `bench:soak` — process-tree resource sampler.
 *
 * What it measures: the whole process tree rooted at the measured process —
 * total Working Set, CPU (single-core normalized and total-core), handles and
 * threads — sampled every 5–10 s, with P50/P95/peak, tail slope and a growth
 * bound. Gaps or clock anomalies make the run `unqualified`; two interrupted
 * segments are never stitched into one curve.
 *
 * Safety (host red lines):
 * - the real desktop app is only launched behind the M1-07 visible-window
 *   opt-in (`PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW=1`); the default run
 *   refuses with exit code 3, creates no process and writes no report;
 * - the sampler only reads process metrics through one hidden PowerShell
 *   child (`windowsHide: true`, `-NoProfile -NonInteractive -WindowStyle Hidden`);
 * - no screen capture, no input injection, no display-mode switch.
 *
 * `--target self` samples this bench process tree instead of the app. It
 * creates no application process and exists so the sampler itself can be
 * validated on a host where the app cannot be started windowless.
 *
 * `--duration 30m` is the M2 smoke; `8h` / `72h` are accepted and documented
 * but are not executed in this slice.
 *
 * Usage:
 *   node scripts/bench-soak.mjs --target self --duration 2m --out <file>
 *   PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW=1 node scripts/bench-soak.mjs \
 *        --duration 30m --out <file>
 *   node scripts/bench-soak.mjs --analyze <report.json>
 *
 * No shebang on purpose (see `tests/smoke/eol-guard.test.ts`).
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { findSensitiveStrings, visibleWindowOptInAllowed } from "./bench-startup.mjs";
import { generateDataset } from "./generate-dataset.mjs";
import {
  assertNotInsideGitWorktree,
  describeEnvironment,
  EXIT_OK,
  EXIT_REFUSED,
  EXIT_USAGE,
  EXIT_VIOLATION,
  isMonotonicLeak,
  linearSlope,
  nearestRankPercentile,
  parseDurationMs,
  PREREGISTERED,
  readGitInfo,
  S_STANDARD,
  SOAK_MEASUREMENT_LEVEL,
  SUITE_KIND_SOAK,
  SUITE_PROFILE,
  SUITE_REF_LABEL,
  THRESHOLDS,
  validateSoakReport,
  VERDICT_FAIL,
  VERDICT_INSUFFICIENT,
  VERDICT_PASS,
  VERDICT_UNQUALIFIED,
} from "./bench-suite.mjs";

export const DESKTOP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const REPO_ROOT = path.resolve(DESKTOP_ROOT, "..", "..");
export const DEFAULT_EXE_RELATIVE = "src-tauri/target/release/personal-hq-desktop.exe";
export const BUILD_HINT =
  "pnpm --dir apps/desktop install --frozen-lockfile && pnpm --dir apps/desktop run build";
export const POWERSHELL = path.join(
  process.env.SystemRoot ?? "C:\\Windows",
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);

const TREE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$root = [int]$env:PHQ_BENCH_ROOT_PID",
  "$all = @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,KernelModeTime,UserModeTime,HandleCount,ThreadCount)",
  "$byPid = @{}",
  "foreach ($p in $all) { $byPid[[int]$p.ProcessId] = $p }",
  "$children = @{}",
  "foreach ($p in $all) { $k = [int]$p.ParentProcessId; if (-not $children.ContainsKey($k)) { $children[$k] = New-Object System.Collections.ArrayList }; [void]$children[$k].Add([int]$p.ProcessId) }",
  "$seen = @{}",
  "$stack = New-Object System.Collections.Stack",
  "$stack.Push($root)",
  "$out = New-Object System.Collections.ArrayList",
  "while ($stack.Count -gt 0) {",
  "  $id = $stack.Pop()",
  "  if ($id -eq $PID -or $seen.ContainsKey($id)) { continue }",
  "  $seen[$id] = $true",
  "  $p = $byPid[$id]",
  "  if ($null -ne $p) {",
  "    [void]$out.Add([pscustomobject]@{ pid = [int]$p.ProcessId; parentPid = [int]$p.ParentProcessId; workingSetBytes = [int64]$p.WorkingSetSize; kernelTime100ns = [int64]$p.KernelModeTime; userTime100ns = [int64]$p.UserModeTime; handles = [int]$p.HandleCount; threads = [int]$p.ThreadCount })",
  "  }",
  "  if ($children.ContainsKey($id)) { foreach ($c in $children[$id]) { $stack.Push($c) } }",
  "}",
  "$out | ConvertTo-Json -Compress -Depth 3",
].join("; ");

/**
 * One process-tree snapshot via a single hidden PowerShell child.
 * Returns `[]` when the root process no longer exists.
 */
export function sampleProcessTree(rootPid) {
  const stdout = execFileSync(
    POWERSHELL,
    ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", TREE_SCRIPT],
    {
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, PHQ_BENCH_ROOT_PID: String(rootPid) },
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  const text = stdout.trim();
  if (text === "") {
    return [];
  }
  const parsed = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function mb(bytes) {
  return bytes / (1024 * 1024);
}

/** Summarize one sampled curve. Pure; used by the runner and by `--analyze`. */
export function summarizeSoakSamples(samples, intervalSeconds) {
  const workingSet = samples.map((sample) => sample.workingSetMb);
  const deltaSamples = samples.filter((sample) => sample.wallMs === undefined || sample.wallMs > 0);
  const cpuSource = deltaSamples.length > 0 ? deltaSamples : samples;
  const cpuSingle = cpuSource.map((sample) => sample.cpuSingleCorePercent);
  const cpuTotal = cpuSource.map((sample) => sample.cpuTotalPercent ?? 0);
  const handles = samples.map((sample) => sample.handles ?? 0);
  const threads = samples.map((sample) => sample.threads ?? 0);
  const sortedWs = [...workingSet].sort((left, right) => left - right);
  const sortedCpuSingle = [...cpuSingle].sort((left, right) => left - right);
  const sortedCpuTotal = [...cpuTotal].sort((left, right) => left - right);
  const sortedHandles = [...handles].sort((left, right) => left - right);
  const sortedThreads = [...threads].sort((left, right) => left - right);
  const tailCount = Math.max(2, Math.floor(samples.length / 5));
  const tail = workingSet.slice(Math.max(0, samples.length - tailCount));
  const slopePerSample = linearSlope(tail);
  const slopeMbPerHour = slopePerSample * (3600 / intervalSeconds);
  const netGrowthMb = tail.length >= 2 ? tail[tail.length - 1] - tail[0] : 0;
  return {
    workingSet: {
      count: workingSet.length,
      p50Mb: round3(nearestRankPercentile(sortedWs, 0.5)),
      p95Mb: round3(nearestRankPercentile(sortedWs, 0.95)),
      peakMb: round3(sortedWs[sortedWs.length - 1]),
      meanMb: round3(workingSet.reduce((total, value) => total + value, 0) / workingSet.length),
      growthMb: round3(workingSet[workingSet.length - 1] - workingSet[0]),
    },
    cpuSingleCore: {
      meanPercent: round3(cpuSingle.reduce((total, value) => total + value, 0) / cpuSingle.length),
      p50Percent: round3(nearestRankPercentile(sortedCpuSingle, 0.5)),
      p95Percent: round3(nearestRankPercentile(sortedCpuSingle, 0.95)),
      peakPercent: round3(sortedCpuSingle[sortedCpuSingle.length - 1]),
    },
    cpuTotal: {
      meanPercent: round3(cpuTotal.reduce((total, value) => total + value, 0) / cpuTotal.length),
      p50Percent: round3(nearestRankPercentile(sortedCpuTotal, 0.5)),
      p95Percent: round3(nearestRankPercentile(sortedCpuTotal, 0.95)),
      peakPercent: round3(sortedCpuTotal[sortedCpuTotal.length - 1]),
    },
    handles: {
      p50: nearestRankPercentile(sortedHandles, 0.5),
      p95: nearestRankPercentile(sortedHandles, 0.95),
      peak: sortedHandles[sortedHandles.length - 1],
    },
    threads: {
      p50: nearestRankPercentile(sortedThreads, 0.5),
      p95: nearestRankPercentile(sortedThreads, 0.95),
      peak: sortedThreads[sortedThreads.length - 1],
    },
    tail: {
      sampleCount: tail.length,
      slopeMbPerHour: round3(slopeMbPerHour),
      netGrowthMb: round3(netGrowthMb),
      monotonicLeak: isMonotonicLeak(tail, 0.5),
    },
  };
}

/**
 * Evaluate the frozen provisional KR2.3 thresholds. A 30m smoke can judge
 * memory P95 and steady CPU; the monotonic-leak criterion is only gated for
 * runs of 8h or longer, and is always reported.
 */
export function evaluateSoakVerdict(summary, options = {}) {
  const thresholds = options.thresholds ?? THRESHOLDS;
  const durationMs = options.durationMs ?? 0;
  const anomalies = options.anomalies ?? [];
  const violations = [];
  if (anomalies.length > 0) {
    return {
      state: VERDICT_UNQUALIFIED,
      violations: anomalies.map((anomaly) => `clock or sampling anomaly: ${anomaly}`),
    };
  }
  if (summary === null || typeof summary !== "object") {
    return { state: VERDICT_INSUFFICIENT, violations: ["no summary statistics"] };
  }
  if (summary.workingSet.p95Mb > thresholds.kr23IdleMemoryP95Mb) {
    violations.push(
      `working set p95 ${summary.workingSet.p95Mb}MB exceeds provisional ${thresholds.kr23IdleMemoryP95Mb}MB`,
    );
  }
  if (summary.cpuSingleCore.meanPercent > thresholds.kr23SteadyCpuSingleCorePercentMax) {
    violations.push(
      `steady CPU mean ${summary.cpuSingleCore.meanPercent}% exceeds provisional ${thresholds.kr23SteadyCpuSingleCorePercentMax}% (single-core normalized)`,
    );
  }
  if (durationMs >= 8 * 3_600_000) {
    if (summary.tail.slopeMbPerHour > thresholds.kr23MonotonicLeakMaxSlopeMbPerHour) {
      violations.push(
        `tail slope ${summary.tail.slopeMbPerHour}MB/h exceeds ${thresholds.kr23MonotonicLeakMaxSlopeMbPerHour}MB/h`,
      );
    }
    if (summary.tail.monotonicLeak) {
      violations.push("tail working set exhibits monotonic leak growth");
    }
  }
  return { state: violations.length === 0 ? VERDICT_PASS : VERDICT_FAIL, violations };
}

/** Read-only recomputation used by `--analyze`; writes nothing. */
export function analyzeSoakReport(report) {
  const validation = validateSoakReport(report);
  const samples = Array.isArray(report?.sampler?.samples) ? report.sampler.samples : [];
  const interval = report?.sampler?.intervalSeconds ?? PREREGISTERED.soakIntervalSeconds;
  const summary = samples.length > 0 ? summarizeSoakSamples(samples, interval) : null;
  const anomalies = samples
    .filter((sample) => sample?.anomaly !== null && sample?.anomaly !== undefined)
    .map((sample) => `${sample.index}: ${sample.anomaly}`);
  let expectedPlannedSamples = report?.duration?.plannedSamples;
  if (typeof report?.duration?.requested === "string" && Number.isInteger(interval) && interval >= 1) {
    try {
      const derivedPlanned = Math.max(
        1,
        Math.floor(parseDurationMs(report.duration.requested) / (interval * 1000)),
      );
      expectedPlannedSamples = Math.max(
        Number.isInteger(expectedPlannedSamples) ? expectedPlannedSamples : 0,
        derivedPlanned,
      );
    } catch {
      // invalid requested duration is already captured by validateSoakReport
    }
  }
  if (Number.isInteger(expectedPlannedSamples) && samples.length < expectedPlannedSamples) {
    anomalies.push(
      `captured ${samples.length} of ${expectedPlannedSamples} planned samples (root process exited or interrupted)`,
    );
  }
  // Derive effective duration from sample timestamps so tampering `duration.executedMs`
  // downward cannot bypass the >=8h leak gate.
  const lastAtMs =
    samples.length > 0 && Number.isFinite(samples[samples.length - 1]?.atMs)
      ? samples[samples.length - 1].atMs
      : 0;
  const reportedExecutedMs = Number.isFinite(report?.duration?.executedMs)
    ? report.duration.executedMs
    : 0;
  const effectiveDurationMs = Math.max(reportedExecutedMs, lastAtMs);
  const verdict = evaluateSoakVerdict(summary, {
    durationMs: effectiveDurationMs,
    anomalies,
  });
  const sensitive = findSensitiveStrings(report);
  const verdictMatches = JSON.stringify(verdict) === JSON.stringify(report?.verdict ?? null);
  const errors = [
    ...validation.errors,
    ...sensitive.map((pattern) => `sensitive pattern: ${pattern}`),
  ];
  if (!verdictMatches) {
    errors.push("reported verdict does not match independently recomputed verdict");
  }
  return {
    ok: validation.ok && sensitive.length === 0 && verdictMatches,
    errors,
    recomputedSummary: summary,
    recomputedVerdict: verdict,
    reportedVerdict: report?.verdict ?? null,
    verdictMatches,
  };
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = argv[index + 1];
    switch (arg) {
      case "--out":
        options.out = value;
        index += 1;
        break;
      case "--analyze":
        options.analyze = value;
        index += 1;
        break;
      case "--duration":
        options.duration = value;
        index += 1;
        break;
      case "--interval":
        options.intervalSeconds = Number.parseInt(value, 10);
        index += 1;
        break;
      case "--target":
        options.target = value;
        index += 1;
        break;
      case "--exe":
        options.exePath = value;
        index += 1;
        break;
      case "--allow-visible-window":
        options.allowVisibleWindow = true;
        break;
      case "--help":
        options.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function usage() {
  return [
    "node scripts/bench-soak.mjs --target self --duration 2m --out <file outside the repo>",
    "PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW=1 node scripts/bench-soak.mjs --duration 30m --out <file>",
    "node scripts/bench-soak.mjs --analyze <report.json>",
  ].join("\n");
}

export class SoakRefusal extends Error {
  constructor(message) {
    super(message);
    this.name = "SoakRefusal";
  }
}

export async function runBenchSoak(options = {}) {
  const target = options.target ?? "app";
  if (target !== "app" && target !== "self") {
    throw new Error("--target must be app or self");
  }
  // Refusal comes first: the default run must exit 3 without creating a
  // process or a report, even when other arguments are missing.
  if (target === "app" && !visibleWindowOptInAllowed(options.allowVisibleWindow)) {
    throw new SoakRefusal(
      "refusing to launch the desktop app: it always creates a visible main window and registers a tray icon; set PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW=1 to opt in explicitly",
    );
  }
  const durationMs = parseDurationMs(options.duration ?? "30m");
  const intervalSeconds = options.intervalSeconds ?? PREREGISTERED.soakIntervalSeconds;
  if (
    !Number.isInteger(intervalSeconds) ||
    intervalSeconds < PREREGISTERED.soakMinIntervalSeconds ||
    intervalSeconds > PREREGISTERED.soakMaxIntervalSeconds
  ) {
    throw new Error(
      `--interval must be between ${PREREGISTERED.soakMinIntervalSeconds} and ${PREREGISTERED.soakMaxIntervalSeconds} seconds`,
    );
  }
  const outPath = options.out;
  if (typeof outPath !== "string" || outPath.trim() === "") {
    throw new Error("--out is required and must point outside the repository");
  }
  const resolvedOut = path.resolve(outPath);
  assertNotInsideGitWorktree(resolvedOut);

  const sampleTree = options.sampleTree ?? sampleProcessTree;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => Date.now());

  let child = null;
  let appWorkDir = null;
  let rootPid = process.pid;
  let targetDescription = "bench harness process tree (node)";
  const environment = options.environment ?? describeEnvironment();
  const logicalCores = Math.max(1, environment.cpu?.logicalCores ?? os.cpus().length);
  if (target === "app") {
    const exePath = path.resolve(
      options.exePath ?? path.join(DESKTOP_ROOT, DEFAULT_EXE_RELATIVE),
    );
    if (!existsSync(exePath)) {
      throw new Error(`missing built release executable; build it first with: ${BUILD_HINT}`);
    }
    appWorkDir = mkdtempSync(path.join(os.tmpdir(), "phq-m2-05-soak-app-"));
    const datasetDir = path.join(appWorkDir, "dataset");
    const webviewDir = path.join(appWorkDir, "webview2");
    mkdirSync(webviewDir, { recursive: true });
    generateDataset({
      outDir: datasetDir,
      seed: S_STANDARD.seed,
      bots: S_STANDARD.bots,
      projects: S_STANDARD.projects,
      sessions: S_STANDARD.workOrders,
      traceEvents: S_STANDARD.traceEvents,
      logLines: S_STANDARD.logLines,
    });
    child = spawn(exePath, [], {
      windowsHide: true,
      stdio: "ignore",
      env: {
        ...process.env,
        DESKTOP_HOME: path.join(datasetDir, "desktop-home"),
        PA_HOME: path.join(datasetDir, "pa-home"),
        WEBVIEW2_USER_DATA_FOLDER: webviewDir,
      },
    });
    rootPid = child.pid ?? 0;
    targetDescription = "personal-hq-desktop.exe process tree";
  }

  const samples = [];
  const anomalies = [];
  let previousCpuByPid = null;
  let previousAt = null;
  const startedAt = now();
  const plannedSamples = Math.max(1, Math.floor(durationMs / (intervalSeconds * 1000)));
  try {
    for (let index = 1; index <= plannedSamples; index += 1) {
      await sleep(intervalSeconds * 1000);
      const at = now();
      const tree = sampleTree(rootPid);
      if (tree.length === 0) {
        anomalies.push(`sample ${index}: root process ${rootPid} is gone`);
        break;
      }
      const workingSetBytes = tree.reduce((total, entry) => total + entry.workingSetBytes, 0);
      const handles = tree.reduce((total, entry) => total + entry.handles, 0);
      const threads = tree.reduce((total, entry) => total + entry.threads, 0);
      const currentCpuByPid = new Map();
      for (const entry of tree) {
        currentCpuByPid.set(entry.pid, entry.kernelTime100ns + entry.userTime100ns);
      }
      const wallMs = previousAt === null ? 0 : at - previousAt;
      let cpuSingleCorePercent = 0;
      let anomaly = null;
      if (previousCpuByPid !== null) {
        if (wallMs <= 0) {
          anomaly = `non-positive wall delta ${wallMs}ms`;
        } else if (wallMs > intervalSeconds * 1000 * PREREGISTERED.soakClockGapFactor) {
          anomaly = `wall delta ${wallMs}ms exceeds ${PREREGISTERED.soakClockGapFactor}x the interval`;
        } else {
          // Per-PID delta accounting: exited child processes never subtract
          // their historical CPU from the tree sum, and newly spawned child
          // processes contribute their observed CPU time since creation.
          let deltaCpu100ns = 0;
          for (const [pid, currentCpu] of currentCpuByPid.entries()) {
            const priorCpu = previousCpuByPid.get(pid);
            if (priorCpu === undefined) {
              deltaCpu100ns += Math.max(0, currentCpu);
            } else if (currentCpu >= priorCpu) {
              deltaCpu100ns += currentCpu - priorCpu;
            } else {
              deltaCpu100ns += Math.max(0, currentCpu);
            }
          }
          const cpuSeconds = deltaCpu100ns / 1e7;
          cpuSingleCorePercent = (cpuSeconds / (wallMs / 1000)) * 100;
        }
      }
      if (anomaly !== null) {
        anomalies.push(`sample ${index}: ${anomaly}`);
      }
      samples.push({
        index,
        atMs: at - startedAt,
        wallMs,
        workingSetMb: round3(mb(workingSetBytes)),
        cpuSingleCorePercent: round3(cpuSingleCorePercent),
        cpuTotalPercent: round3(cpuSingleCorePercent / logicalCores),
        handles,
        threads,
        processCount: tree.length,
        anomaly,
      });
      previousCpuByPid = currentCpuByPid;
      previousAt = at;
    }
  } finally {
    if (child !== null && child.pid !== undefined) {
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        });
      } else {
        try {
          process.kill(child.pid);
        } catch {
          // the child already exited; nothing to clean up
        }
      }
    }
    if (appWorkDir !== null) {
      rmSync(appWorkDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }

  const executedMs = now() - startedAt;
  const summary = samples.length > 0 ? summarizeSoakSamples(samples, intervalSeconds) : null;
  const verdict = evaluateSoakVerdict(summary, { durationMs: executedMs, anomalies });
  const git = options.git ?? readGitInfo(REPO_ROOT);
  const report = {
    schema: "desktop-bench/v1",
    kind: SUITE_KIND_SOAK,
    profile: SUITE_PROFILE,
    provisional: true,
    notFormalRefStd: true,
    refLabel: SUITE_REF_LABEL,
    generatedAt: new Date(now()).toISOString(),
    gitSha: git.head,
    git,
    command:
      options.command ??
      `node scripts/bench-soak.mjs --target ${target} --duration ${options.duration ?? "30m"} --out <evidence>`,
    environment,
    measurement: {
      level: SOAK_MEASUREMENT_LEVEL,
      disclosure:
        "进程树采样（Working Set / CPU / 句柄 / 线程），不含 GC 指标；GC 需宿主侧埋点，本切片未实现。",
    },
    target: { kind: target, description: targetDescription },
    duration: {
      requested: options.duration ?? "30m",
      requestedMs: durationMs,
      executedMs,
      plannedSamples,
    },
    preregistered: { runs: plannedSamples, intervalSeconds, thresholds: THRESHOLDS },
    sampler: { intervalSeconds, sampleCount: samples.length, samples },
    summary,
    verdict,
  };
  const validation = validateSoakReport(report);
  const sensitive = findSensitiveStrings(report);
  if (!validation.ok || sensitive.length > 0) {
    throw new Error(
      `report failed self-validation: ${[...validation.errors, ...sensitive].join("; ")}`,
    );
  }
  writeFileSync(resolvedOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return { report, outPath: resolvedOut };
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help === true) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (typeof options.analyze === "string") {
    const report = JSON.parse(readFileSync(path.resolve(options.analyze), "utf8"));
    const analysis = analyzeSoakReport(report);
    process.stdout.write(`${JSON.stringify(analysis, null, 2)}\n`);
    process.exitCode =
      analysis.ok && analysis.verdictMatches && analysis.recomputedVerdict.state === VERDICT_PASS
        ? EXIT_OK
        : EXIT_VIOLATION;
    return;
  }
  const { report, outPath } = await runBenchSoak(options);
  process.stdout.write(
    `${JSON.stringify(
      {
        schema: report.schema,
        kind: report.kind,
        profile: report.profile,
        provisional: report.provisional,
        notFormalRefStd: report.notFormalRefStd,
        target: report.target,
        sampleCount: report.sampler.sampleCount,
        summary: report.summary,
        verdict: report.verdict.state,
        violations: report.verdict.violations,
        outPath,
      },
      null,
      2,
    )}\n`,
  );
  process.exitCode = report.verdict.state === VERDICT_PASS ? EXIT_OK : EXIT_VIOLATION;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  main(process.argv.slice(2)).catch((error) => {
    if (error instanceof SoakRefusal) {
      process.stderr.write(`bench-soak refused: ${error.message}\n`);
      process.exitCode = EXIT_REFUSED;
      return;
    }
    process.stderr.write(`bench-soak failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = EXIT_USAGE;
  });
}
