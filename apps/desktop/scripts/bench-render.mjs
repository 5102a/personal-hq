/**
 * M2-05 `bench:render` — component-level render benchmark CLI.
 *
 * What it measures: the pre-registered interactions of the read-only views
 * rendered with the frozen `S-Standard` dataset under vitest + jsdom.
 * What it does NOT measure: real WebView2 frame timing, GPU, compositor or
 * window message loop. Every report therefore carries
 * `measurement.level = "component-jsdom"` and `droppedFrames = null`.
 *
 * Exit codes: 0 = provisional thresholds met, 1 = threshold violation or
 * invalid report, 2 = argument/environment error. This script never launches
 * the desktop app, so the visible-window opt-in refusal (exit 3) does not
 * apply here; `bench:soak` owns that gate.
 *
 * Usage:
 *   node scripts/bench-render.mjs --out <file outside the repo> [--runs 20]
 *   node scripts/bench-render.mjs --analyze <report.json>
 *
 * No shebang on purpose (see `tests/smoke/eol-guard.test.ts`).
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { findSensitiveStrings } from "./bench-startup.mjs";
import {
  assertNotInsideGitWorktree,
  computePercentileStats,
  describeEnvironment,
  evaluateVerdict,
  EXIT_OK,
  EXIT_USAGE,
  EXIT_VIOLATION,
  PREREGISTERED,
  readGitInfo,
  RENDER_MEASUREMENT_DISCLOSURE,
  RENDER_MEASUREMENT_LEVEL,
  SUITE_KIND_RENDER,
  SUITE_PROFILE,
  SUITE_REF_LABEL,
  THRESHOLDS,
  validateRenderReport,
} from "./bench-suite.mjs";

export const DESKTOP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const REPO_ROOT = path.resolve(DESKTOP_ROOT, "..", "..");
export const HARNESS_TEST = path.join("tests", "bench", "render-bench.test.tsx");
export const MINIMUM_RUNS = PREREGISTERED.runs;

/** Assemble a `desktop-bench/v1` render report from harness measurements. */
export function buildRenderReport(raw, context) {
  const scenarios = (raw.scenarios ?? []).map((scenario) => {
    const samples = Array.isArray(scenario.samples) ? scenario.samples : [];
    const durations = samples.map((sample) => sample.durationMs);
    return {
      id: scenario.id,
      description: scenario.description,
      sampleCount: samples.length,
      failedCount: samples.filter((sample) => sample.ok !== true).length,
      longTaskCount: samples.reduce((total, sample) => total + (sample.longTasks ?? 0), 0),
      missedRenderCount: samples.reduce((total, sample) => total + (sample.missedRenders ?? 0), 0),
      stats: durations.length > 0 ? computePercentileStats(durations) : null,
      samples,
    };
  });

  const verdict = evaluateVerdict(scenarios, { requiredRuns: context.runs });

  return {
    schema: "desktop-bench/v1",
    kind: SUITE_KIND_RENDER,
    profile: SUITE_PROFILE,
    provisional: true,
    notFormalRefStd: true,
    refLabel: SUITE_REF_LABEL,
    generatedAt: context.generatedAt,
    gitSha: context.git.head,
    git: context.git,
    command: context.command,
    environment: context.environment,
    measurement: {
      level: RENDER_MEASUREMENT_LEVEL,
      disclosure: RENDER_MEASUREMENT_DISCLOSURE,
      frameTimingAvailable: false,
      droppedFrames: null,
      droppedFramesReason: "jsdom 无合成器与帧时钟，掉帧不可观测，如实置 null。",
    },
    dataset: raw.dataset,
    preregistered: {
      runs: context.runs,
      renderTimeoutMs: raw.timeoutMs,
      longTaskMs: raw.longTaskMs,
      thresholds: THRESHOLDS,
    },
    scenarios,
    verdict,
  };
}

/** Read-only recomputation used by `--analyze`; writes nothing. */
export function analyzeRenderReport(report) {
  const validation = validateRenderReport(report, { minimumRuns: MINIMUM_RUNS });
  const scenarios = Array.isArray(report?.scenarios) ? report.scenarios : [];
  const verdict = evaluateVerdict(scenarios, { requiredRuns: MINIMUM_RUNS });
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
      case "--runs":
        options.runs = Number.parseInt(value, 10);
        index += 1;
        break;
      case "--allow-fewer-than-20":
        options.allowFewer = true;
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
    "node scripts/bench-render.mjs --out <file outside the repo> [--runs 20]",
    "node scripts/bench-render.mjs --analyze <report.json>",
  ].join("\n");
}

function runHarness({ runs, timeoutMs, longTaskMs, rawOut }) {
  const vitestEntry = path.join(DESKTOP_ROOT, "node_modules", "vitest", "vitest.mjs");
  const result = spawnSync(
    process.execPath,
    [vitestEntry, "run", HARNESS_TEST, "--reporter=dot"],
    {
      cwd: DESKTOP_ROOT,
      encoding: "utf8",
      windowsHide: true,
      env: {
        ...process.env,
        PERSONAL_HQ_M2_05_BENCH: "1",
        PERSONAL_HQ_M2_05_RUNS: String(runs),
        PERSONAL_HQ_M2_05_TIMEOUT_MS: String(timeoutMs),
        PERSONAL_HQ_M2_05_LONG_TASK_MS: String(longTaskMs),
        PERSONAL_HQ_M2_05_RAW_OUT: rawOut,
      },
    },
  );
  if (result.error) {
    throw new Error(`cannot start vitest: ${result.error.message}`);
  }
  return result;
}

export async function runBenchRender(options = {}) {
  const runs = options.runs ?? MINIMUM_RUNS;
  if (!Number.isInteger(runs) || runs < 1) {
    throw new Error("runs must be a positive integer");
  }
  if (runs < MINIMUM_RUNS && options.allowFewer !== true) {
    throw new Error(
      `runs must be at least ${MINIMUM_RUNS} (pass --allow-fewer-than-20 only for harness checks)`,
    );
  }
  const outPath = options.out;
  if (typeof outPath !== "string" || outPath.trim() === "") {
    throw new Error("--out is required and must point outside the repository");
  }
  const resolvedOut = path.resolve(outPath);
  assertNotInsideGitWorktree(resolvedOut);

  const workDir = mkdtempSync(path.join(os.tmpdir(), "phq-m2-05-render-"));
  const rawOut = path.join(workDir, "raw.json");
  try {
    const harness = runHarness({
      runs,
      timeoutMs: PREREGISTERED.renderTimeoutMs,
      longTaskMs: PREREGISTERED.longTaskMs,
      rawOut,
    });
    if (harness.status !== 0) {
      throw new Error(
        `render harness failed (exit ${harness.status}):\n${harness.stdout ?? ""}\n${harness.stderr ?? ""}`,
      );
    }
    const raw = JSON.parse(readFileSync(rawOut, "utf8"));
    const git = options.git ?? readGitInfo(REPO_ROOT);
    const report = buildRenderReport(raw, {
      runs,
      git,
      environment: options.environment ?? describeEnvironment(),
      generatedAt: (options.now ?? (() => new Date()))().toISOString(),
      command: options.command ?? `node scripts/bench-render.mjs --out <evidence> --runs ${runs}`,
    });
    const validation = validateRenderReport(report, { minimumRuns: runs });
    const sensitive = findSensitiveStrings(report);
    if (!validation.ok || sensitive.length > 0) {
      throw new Error(
        `report failed self-validation: ${[...validation.errors, ...sensitive].join("; ")}`,
      );
    }
    writeFileSync(resolvedOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    return { report, outPath: resolvedOut };
  } finally {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function exitCodeFor(report) {
  return report.verdict.state === "pass" ? EXIT_OK : EXIT_VIOLATION;
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help === true) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (typeof options.analyze === "string") {
    const report = JSON.parse(readFileSync(path.resolve(options.analyze), "utf8"));
    const analysis = analyzeRenderReport(report);
    process.stdout.write(`${JSON.stringify(analysis, null, 2)}\n`);
    process.exitCode =
      analysis.ok && analysis.verdictMatches && analysis.recomputedVerdict.state === "pass"
        ? EXIT_OK
        : EXIT_VIOLATION;
    return;
  }
  const { report, outPath } = await runBenchRender(options);
  process.stdout.write(
    `${JSON.stringify(
      {
        schema: report.schema,
        kind: report.kind,
        profile: report.profile,
        provisional: report.provisional,
        notFormalRefStd: report.notFormalRefStd,
        verdict: report.verdict.state,
        violations: report.verdict.violations,
        scenarios: report.scenarios.map((scenario) => ({
          id: scenario.id,
          sampleCount: scenario.sampleCount,
          p50Ms: scenario.stats?.p50Ms ?? null,
          p95Ms: scenario.stats?.p95Ms ?? null,
          p99Ms: scenario.stats?.p99Ms ?? null,
          failedCount: scenario.failedCount,
        })),
        dataset: report.dataset,
        outPath,
      },
      null,
      2,
    )}\n`,
  );
  process.exitCode = exitCodeFor(report);
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`bench-render failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = EXIT_USAGE;
  });
}
