/**
 * M2-05 shared bench-suite contract for `bench:render` and `bench:soak`.
 *
 * This module is deliberately free of side effects so it can be imported by
 * the CLI entry points (`bench-render.mjs`, `bench-soak.mjs`) and by vitest
 * without executing a benchmark. It never launches a process, never writes a
 * file and never reads the network.
 *
 * Contract (frozen before any measurement):
 * - schema `desktop-bench/v1` (same string as M1-07 `bench-startup.mjs`);
 * - profile `ref-dev` + `provisional: true` + `notFormalRefStd: true`, so a
 *   Ref-Dev run can never be read as a formal Ref-Std KR2 result;
 * - dataset `S-Standard` with seed `20261219` and frozen counts;
 * - pre-registered run count, timeout and long-task threshold;
 * - every failed or timed-out sample stays in the distribution (censored at
 *   the pre-registered timeout) and is additionally counted as a violation;
 * - thresholds are evaluated, never relaxed: `evaluateVerdict` only reads the
 *   frozen `THRESHOLDS` constant.
 *
 * No file in this module may contain a shebang: the repository runs these
 * scripts as `node <file>.mjs` and a shebang + CRLF checkout breaks the
 * Vite/Vitest module transform (see `tests/smoke/eol-guard.test.ts`).
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BENCH_SCHEMA } from "./bench-startup.mjs";

export { BENCH_SCHEMA };

export const SUITE_KIND_RENDER = "render";
export const SUITE_KIND_SOAK = "soak";
export const SUITE_KINDS = [SUITE_KIND_RENDER, SUITE_KIND_SOAK];

/** Every M2-05 report is a Ref-Dev provisional baseline, never a formal result. */
export const SUITE_PROFILE = "ref-dev";
export const SUITE_REF_LABEL = "Ref-Dev";
export const RENDER_MEASUREMENT_LEVEL = "component-jsdom";
export const RENDER_MEASUREMENT_DISCLOSURE =
  "组件级合成渲染（vitest + jsdom），非真实 WebView2 帧时序；不含真实合成器帧、GPU 或窗口消息循环。";
export const SOAK_MEASUREMENT_LEVEL = "process-tree-sampler";

/** Frozen `S-Standard` dataset parameters (plan §2.3: 8–16 Bot / 50 项目 / 500 WorkOrder / 1 万 Trace 事件). */
export const S_STANDARD = Object.freeze({
  name: "S-Standard",
  seed: 20261219,
  bots: 12,
  projects: 50,
  workOrders: 500,
  traceEvents: 10000,
  logLines: 50000,
});

/** Pre-registered measurement parameters. Changing them invalidates a baseline. */
export const PREREGISTERED = Object.freeze({
  runs: 20,
  renderTimeoutMs: 5000,
  longTaskMs: 50,
  streamEventsPerSecond: 10,
  streamBursts: 10,
  logScrollSteps: 20,
  soakIntervalSeconds: 5,
  soakMinIntervalSeconds: 5,
  soakMaxIntervalSeconds: 10,
  soakClockGapFactor: 3,
});

/**
 * Provisional Ref-Dev thresholds (chief ruling 2026-12-20). They are frozen
 * here and only read by `evaluateVerdict`; no CLI flag can change them.
 */
export const THRESHOLDS = Object.freeze({
  kr22ViewSwitchP95Ms: 200,
  kr22LongTaskMs: 50,
  kr22LongTaskShareMax: 0.05,
  kr23IdleMemoryP95Mb: 400,
  kr23SteadyCpuSingleCorePercentMax: 1,
  kr23MonotonicLeakMaxSlopeMbPerHour: 0.5,
});

export const EXIT_OK = 0;
export const EXIT_VIOLATION = 1;
export const EXIT_USAGE = 2;
export const EXIT_REFUSED = 3;

export const VERDICT_PASS = "pass";
export const VERDICT_FAIL = "fail";
export const VERDICT_INSUFFICIENT = "insufficient-data";
export const VERDICT_UNQUALIFIED = "unqualified";

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

/** Nearest-rank percentile over an ascending array (rank 1-based). */
export function nearestRankPercentile(sorted, fraction) {
  if (sorted.length === 0) {
    throw new Error("nearestRankPercentile requires at least one value");
  }
  const rank = Math.max(1, Math.ceil(fraction * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1];
}

/**
 * P50/P95/P99 (nearest-rank) plus bounds and mean. Every value must be a
 * finite number; callers pass the full sample list including censored
 * (failed/timeout) samples.
 */
export function computePercentileStats(values) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error("computePercentileStats requires at least one sample");
  }
  for (const value of values) {
    if (!Number.isFinite(value)) {
      throw new Error("computePercentileStats requires finite numbers");
    }
  }
  const sorted = [...values].sort((left, right) => left - right);
  const count = sorted.length;
  const sum = sorted.reduce((total, value) => total + value, 0);
  return {
    count,
    minMs: round3(sorted[0]),
    maxMs: round3(sorted[count - 1]),
    p50Ms: round3(nearestRankPercentile(sorted, 0.5)),
    p95Ms: round3(nearestRankPercentile(sorted, 0.95)),
    p99Ms: round3(nearestRankPercentile(sorted, 0.99)),
    meanMs: round3(sum / count),
    percentileMethod: "nearest-rank",
  };
}

/**
 * Independent re-implementation used only by the validator, so a bug in
 * `computePercentileStats` cannot validate itself.
 */
export function recomputePercentileStatsIndependently(values) {
  const ordered = Array.from(values).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const count = ordered.length;
  const pick = (fraction) => {
    const rank = Math.max(1, Math.ceil((fraction * 100 * count) / 100));
    return ordered[Math.min(rank, count) - 1];
  };
  let total = 0;
  for (const value of ordered) {
    total += value;
  }
  const to3 = (value) => Math.round(value * 1000) / 1000;
  return {
    count,
    minMs: to3(ordered[0]),
    maxMs: to3(ordered[count - 1]),
    p50Ms: to3(pick(0.5)),
    p95Ms: to3(pick(0.95)),
    p99Ms: to3(pick(0.99)),
    meanMs: to3(total / count),
  };
}

/** Least-squares slope of `values` against their sample index. */
export function linearSlope(values) {
  const count = values.length;
  if (count < 2) {
    return 0;
  }
  const meanX = (count - 1) / 2;
  const meanY = values.reduce((total, value) => total + value, 0) / count;
  let numerator = 0;
  let denominator = 0;
  for (let index = 0; index < count; index += 1) {
    numerator += (index - meanX) * (values[index] - meanY);
    denominator += (index - meanX) ** 2;
  }
  return denominator === 0 ? 0 : numerator / denominator;
}

/**
 * True when the series never decreases beyond `tolerance` (a monotonic leak
 * signature). A single dip larger than the tolerance breaks monotonicity.
 */
export function isMonotonicNonDecreasing(values, tolerance) {
  for (let index = 1; index < values.length; index += 1) {
    if (values[index] < values[index - 1] - tolerance) {
      return false;
    }
  }
  return true;
}

/**
 * True when the tail both stays non-decreasing within `tolerance` AND exhibits
 * positive net growth exceeding `tolerance` (so flat or shrinking curves are
 * never falsely flagged as monotonic leaks).
 */
export function isMonotonicLeak(values, tolerance) {
  if (!Array.isArray(values) || values.length < 2) {
    return false;
  }
  const netGrowth = values[values.length - 1] - values[0];
  if (netGrowth <= tolerance) {
    return false;
  }
  return isMonotonicNonDecreasing(values, tolerance) && linearSlope(values) > 0;
}

export function isValidSha(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
}

/**
 * Environment fingerprint for the report. Only machine-level facts are
 * recorded: no user name, no absolute path, no network address.
 */
export function describeEnvironment() {
  const cpus = os.cpus();
  return {
    os: process.platform === "win32" ? "windows" : process.platform,
    osVersion: `${os.type()} ${os.release()}`,
    arch: process.arch,
    node: process.version,
    cpu: {
      model: cpus.length > 0 ? cpus[0].model.trim() : "unknown",
      logicalCores: Math.max(1, cpus.length),
    },
    memoryGiB: Math.round((os.totalmem() / 1024 ** 3) * 100) / 100,
  };
}

/** Read-only git fingerprint; throws when git is unavailable. */
export function readGitInfo(repoRoot) {
  const run = (args) =>
    execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", windowsHide: true }).trim();
  const head = run(["rev-parse", "HEAD"]);
  if (!isValidSha(head)) {
    throw new Error(`unexpected git head: ${head}`);
  }
  let branch = "detached";
  try {
    branch = run(["rev-parse", "--abbrev-ref", "HEAD"]) || "detached";
  } catch {
    branch = "detached";
  }
  const status = run(["status", "--porcelain"]);
  return { head, branch, dirty: status !== "" };
}

/**
 * Refuse to write evidence inside a git working tree: bench reports are
 * machine evidence, not repository content.
 */
export function assertNotInsideGitWorktree(target) {
  let current = path.resolve(target);
  for (;;) {
    if (existsSync(path.join(current, ".git"))) {
      throw new Error("refusing to write bench evidence inside a git working tree");
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return;
    }
    current = parent;
  }
}

/** Parse `30m` / `8h` / `72h` / `90s` into milliseconds. */
export function parseDurationMs(raw) {
  if (typeof raw !== "string") {
    throw new Error("duration must be a string like 30m, 8h or 72h");
  }
  const match = /^(\d+)(s|m|h)$/.exec(raw.trim());
  if (match === null) {
    throw new Error(`unsupported duration: ${raw}`);
  }
  const amount = Number.parseInt(match[1], 10);
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new Error(`unsupported duration: ${raw}`);
  }
  const unit = { s: 1000, m: 60_000, h: 3_600_000 }[match[2]];
  return amount * unit;
}

/**
 * Evaluate the frozen provisional thresholds against measured scenarios.
 * Returns `{ state, violations, checked }` and never throws.
 */
export function evaluateVerdict(scenarios, options = {}) {
  const thresholds = options.thresholds ?? THRESHOLDS;
  const requiredRuns = options.requiredRuns ?? PREREGISTERED.runs;
  const violations = [];
  const checked = [];
  let hasHardViolation = false;
  let hasInsufficientData = false;
  if (!Array.isArray(scenarios) || scenarios.length === 0) {
    return { state: VERDICT_INSUFFICIENT, violations: ["no scenarios were measured"], checked };
  }
  for (const scenario of scenarios) {
    const id = typeof scenario?.id === "string" ? scenario.id : "unknown";
    const samples = Array.isArray(scenario?.samples) ? scenario.samples : [];
    checked.push(id);
    if (samples.length < requiredRuns) {
      hasInsufficientData = true;
      violations.push(
        `${id}: only ${samples.length} samples, pre-registered minimum is ${requiredRuns}`,
      );
      continue;
    }
    const failed = samples.filter((sample) => sample?.ok !== true).length;
    if (failed > 0) {
      hasHardViolation = true;
      violations.push(`${id}: ${failed} failed or timed-out samples`);
    }
    const missed = samples.reduce(
      (total, sample) => total + (Number.isInteger(sample?.missedRenders) ? sample.missedRenders : 0),
      0,
    );
    if (missed > 0) {
      hasHardViolation = true;
      violations.push(`${id}: ${missed} missed renders`);
    }
    const stats = scenario?.stats;
    if (stats === null || typeof stats !== "object" || !Number.isFinite(stats.p95Ms)) {
      hasInsufficientData = true;
      violations.push(`${id}: stats are missing`);
      continue;
    }
    if (stats.p95Ms > thresholds.kr22ViewSwitchP95Ms) {
      hasHardViolation = true;
      violations.push(
        `${id}: p95 ${stats.p95Ms}ms exceeds provisional ${thresholds.kr22ViewSwitchP95Ms}ms`,
      );
    }
    const longTaskSamples = samples.filter(
      (sample) => Number.isInteger(sample?.longTasks) && sample.longTasks > 0,
    ).length;
    const share = longTaskSamples / samples.length;
    if (share > thresholds.kr22LongTaskShareMax) {
      hasHardViolation = true;
      violations.push(
        `${id}: ${longTaskSamples}/${samples.length} samples contain a long task (>${thresholds.kr22LongTaskMs}ms), above the ${thresholds.kr22LongTaskShareMax} share`,
      );
    }
  }
  const state =
    violations.length === 0
      ? VERDICT_PASS
      : hasHardViolation
        ? VERDICT_FAIL
        : hasInsufficientData
          ? VERDICT_INSUFFICIENT
          : VERDICT_FAIL;
  return {
    state,
    violations,
    checked,
  };
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function checkCommonHeader(report, fail) {
  if (report.schema !== BENCH_SCHEMA) {
    fail(`schema must be ${BENCH_SCHEMA}`);
  }
  if (!SUITE_KINDS.includes(report.kind)) {
    fail(`kind must be one of ${SUITE_KINDS.join(", ")}`);
  }
  if (report.profile !== SUITE_PROFILE) {
    fail(`profile must be ${SUITE_PROFILE}`);
  }
  if (report.provisional !== true) {
    fail("provisional must be true");
  }
  if (report.notFormalRefStd !== true) {
    fail("notFormalRefStd must be true");
  }
  if (report.refLabel !== SUITE_REF_LABEL) {
    fail(`refLabel must be ${SUITE_REF_LABEL}`);
  }
  if (typeof report.generatedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(report.generatedAt)) {
    fail("generatedAt must be an ISO-8601 timestamp");
  }
  if (!isValidSha(report.gitSha)) {
    fail("gitSha must be a 40-character commit sha");
  }
  const git = report.git;
  if (git === null || typeof git !== "object") {
    fail("git must be an object");
  } else {
    if (!isValidSha(git.head)) {
      fail("git.head must be a 40-character commit sha");
    } else if (isValidSha(report.gitSha) && report.gitSha !== git.head) {
      fail("gitSha must match git.head");
    }
    if (!isNonEmptyString(git.branch)) {
      fail("git.branch must be a non-empty string");
    }
    if (typeof git.dirty !== "boolean") {
      fail("git.dirty must be a boolean");
    }
  }
  if (!isNonEmptyString(report.command)) {
    fail("command must be a non-empty string");
  }
  const environment = report.environment;
  if (environment === null || typeof environment !== "object") {
    fail("environment must be an object");
  } else {
    for (const key of ["os", "osVersion", "arch", "node"]) {
      if (!isNonEmptyString(environment[key])) {
        fail(`environment.${key} must be a non-empty string`);
      }
    }
    const cpu = environment.cpu;
    if (cpu === null || typeof cpu !== "object") {
      fail("environment.cpu must be an object");
    } else {
      if (!isNonEmptyString(cpu.model)) {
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
  const measurement = report.measurement;
  if (measurement === null || typeof measurement !== "object") {
    fail("measurement must be an object");
  } else {
    if (!isNonEmptyString(measurement.level)) {
      fail("measurement.level must be a non-empty string");
    }
    if (!isNonEmptyString(measurement.disclosure)) {
      fail("measurement.disclosure must be a non-empty string");
    }
  }
  const preregistered = report.preregistered;
  if (preregistered === null || typeof preregistered !== "object") {
    fail("preregistered must be an object");
  } else if (!Number.isInteger(preregistered.runs) || preregistered.runs < 1) {
    fail("preregistered.runs must be a positive integer");
  }
}

function checkFrozenThresholds(thresholds, prefix, fail) {
  if (thresholds === null || typeof thresholds !== "object" || Array.isArray(thresholds)) {
    fail(`${prefix} must be an object matching frozen THRESHOLDS`);
    return;
  }
  for (const [key, expected] of Object.entries(THRESHOLDS)) {
    if (thresholds[key] !== expected) {
      fail(`${prefix}.${key} must equal frozen value ${expected}`);
    }
  }
}

/**
 * Validate a render report. Returns `{ ok, errors }`; never throws so callers
 * and tests can see every problem at once.
 */
export function validateRenderReport(report, options = {}) {
  const minimumRuns = options.minimumRuns ?? PREREGISTERED.runs;
  const errors = [];
  const fail = (message) => errors.push(message);
  if (report === null || typeof report !== "object" || Array.isArray(report)) {
    return { ok: false, errors: ["report must be an object"] };
  }
  checkCommonHeader(report, fail);
  if (report.kind !== SUITE_KIND_RENDER) {
    fail(`kind must be ${SUITE_KIND_RENDER}`);
  }
  if (report.preregistered !== null && typeof report.preregistered === "object") {
    if (report.preregistered.renderTimeoutMs !== PREREGISTERED.renderTimeoutMs) {
      fail(`preregistered.renderTimeoutMs must equal frozen ${PREREGISTERED.renderTimeoutMs}`);
    }
    if (report.preregistered.longTaskMs !== PREREGISTERED.longTaskMs) {
      fail(`preregistered.longTaskMs must equal frozen ${PREREGISTERED.longTaskMs}`);
    }
    checkFrozenThresholds(report.preregistered.thresholds, "preregistered.thresholds", fail);
  }
  if (report.measurement?.level !== RENDER_MEASUREMENT_LEVEL) {
    fail(`measurement.level must be ${RENDER_MEASUREMENT_LEVEL}`);
  }
  if (report.measurement?.frameTimingAvailable !== false) {
    fail("measurement.frameTimingAvailable must be false for a component-level run");
  }
  if (report.measurement?.droppedFrames !== null) {
    fail("measurement.droppedFrames must be null when no real frame clock exists");
  }

  const dataset = report.dataset;
  if (dataset === null || typeof dataset !== "object") {
    fail("dataset must be an object");
  } else {
    if (dataset.name !== S_STANDARD.name) {
      fail(`dataset.name must be ${S_STANDARD.name}`);
    }
    if (dataset.seed !== S_STANDARD.seed) {
      fail(`dataset.seed must be ${S_STANDARD.seed}`);
    }
    for (const key of ["bots", "projects", "workOrders", "traceEvents", "logLines"]) {
      if (dataset.counts?.[key] !== S_STANDARD[key]) {
        fail(`dataset.counts.${key} must be ${S_STANDARD[key]}`);
      }
    }
    if (!/^[0-9a-f]{64}$/.test(String(dataset.digest ?? ""))) {
      fail("dataset.digest must be a sha256 hex digest");
    }
  }

  const scenarios = report.scenarios;
  if (!Array.isArray(scenarios) || scenarios.length === 0) {
    fail("scenarios must be a non-empty array");
    return { ok: errors.length === 0, errors };
  }
  for (const scenario of scenarios) {
    const id = typeof scenario?.id === "string" ? scenario.id : "unknown";
    const samples = Array.isArray(scenario?.samples) ? scenario.samples : null;
    if (samples === null) {
      fail(`scenarios[${id}].samples must be an array`);
      continue;
    }
    if (scenario.sampleCount !== samples.length) {
      fail(`scenarios[${id}].sampleCount must equal samples.length`);
    }
    if (samples.length < minimumRuns) {
      fail(`scenarios[${id}] must contain at least ${minimumRuns} samples`);
    }
    let allLongTasksValid = true;
    let allMissedValid = true;
    samples.forEach((sample, index) => {
      if (sample === null || typeof sample !== "object") {
        fail(`scenarios[${id}].samples[${index}] must be an object`);
        allLongTasksValid = false;
        allMissedValid = false;
        return;
      }
      if (sample.index !== index + 1) {
        fail(`scenarios[${id}].samples[${index}].index must be ${index + 1}`);
      }
      if (!Number.isFinite(sample.durationMs) || sample.durationMs <= 0) {
        fail(`scenarios[${id}].samples[${index}].durationMs must be a positive number`);
      }
      if (typeof sample.ok !== "boolean") {
        fail(`scenarios[${id}].samples[${index}].ok must be a boolean`);
      }
      if (typeof sample.censored !== "boolean") {
        fail(`scenarios[${id}].samples[${index}].censored must be a boolean`);
      }
      if (!Number.isInteger(sample.missedRenders) || sample.missedRenders < 0) {
        fail(`scenarios[${id}].samples[${index}].missedRenders must be a non-negative integer`);
        allMissedValid = false;
      }
      if (!Number.isInteger(sample.longTasks) || sample.longTasks < 0) {
        fail(`scenarios[${id}].samples[${index}].longTasks must be a non-negative integer`);
        allLongTasksValid = false;
      }
      if (
        sample.ok === false &&
        sample.censored !== true &&
        !(Number.isInteger(sample.missedRenders) && sample.missedRenders > 0)
      ) {
        fail(
          `scenarios[${id}].samples[${index}] failed samples must stay censored or record missedRenders in the distribution`,
        );
      }
    });
    const durations = samples
      .map((sample) => sample?.durationMs)
      .filter((value) => Number.isFinite(value));
    if (durations.length === samples.length && samples.length > 0) {
      const expected = recomputePercentileStatsIndependently(durations);
      const stats = scenario.stats;
      if (stats === null || typeof stats !== "object") {
        fail(`scenarios[${id}].stats must be an object`);
      } else {
        for (const key of ["count", "minMs", "maxMs", "p50Ms", "p95Ms", "p99Ms", "meanMs"]) {
          if (typeof stats[key] !== "number" || Math.abs(stats[key] - expected[key]) > 1e-6) {
            fail(`scenarios[${id}].stats.${key} must equal the independently recomputed value`);
          }
        }
        if (stats.percentileMethod !== "nearest-rank") {
          fail(`scenarios[${id}].stats.percentileMethod must be nearest-rank`);
        }
      }
    }
    const failedCount = samples.filter((sample) => sample?.ok !== true).length;
    if (scenario.failedCount !== failedCount) {
      fail(`scenarios[${id}].failedCount must equal the number of failed samples`);
    }
    if (allLongTasksValid) {
      const longTaskCount = samples.reduce((total, sample) => total + sample.longTasks, 0);
      if (scenario.longTaskCount !== longTaskCount) {
        fail(`scenarios[${id}].longTaskCount must equal the sum of sample longTasks`);
      }
    }
    if (allMissedValid) {
      const missedRenderCount = samples.reduce((total, sample) => total + sample.missedRenders, 0);
      if (scenario.missedRenderCount !== missedRenderCount) {
        fail(`scenarios[${id}].missedRenderCount must equal the sum of sample missedRenders`);
      }
    }
  }

  const verdict = report.verdict;
  if (verdict === null || typeof verdict !== "object") {
    fail("verdict must be an object");
  } else {
    if (![VERDICT_PASS, VERDICT_FAIL, VERDICT_INSUFFICIENT].includes(verdict.state)) {
      fail(`verdict.state must be pass, fail or insufficient-data`);
    }
    if (!Array.isArray(verdict.violations)) {
      fail("verdict.violations must be an array");
    }
  }
  return { ok: errors.length === 0, errors };
}

/** Independent recomputation of soak summary statistics for validation. */
function recomputeSoakSummaryIndependently(samples, intervalSeconds) {
  const rank = (sorted, fraction) => {
    const pos = Math.max(1, Math.ceil((fraction * 100 * sorted.length) / 100)) - 1;
    return sorted[Math.min(pos, sorted.length - 1)];
  };
  const meanOf = (list) => {
    let total = 0;
    for (const value of list) {
      total += value;
    }
    return total / list.length;
  };
  const ws = samples.map((sample) => sample.workingSetMb);
  const sortedWs = Array.from(ws).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const deltaSamples = samples.filter((sample) => sample.wallMs === undefined || sample.wallMs > 0);
  const cpuSource = deltaSamples.length > 0 ? deltaSamples : samples;
  const cpuSingle = cpuSource.map((sample) => sample.cpuSingleCorePercent);
  const sortedCpuSingle = Array.from(cpuSingle).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const cpuTotal = cpuSource.map((sample) => sample.cpuTotalPercent ?? 0);
  const sortedCpuTotal = Array.from(cpuTotal).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const handles = samples.map((sample) => sample.handles);
  const sortedHandles = Array.from(handles).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const threads = samples.map((sample) => sample.threads);
  const sortedThreads = Array.from(threads).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const tailCount = Math.max(2, Math.floor(samples.length / 5));
  const tail = ws.slice(Math.max(0, samples.length - tailCount));
  const slopeMbPerHour = linearSlope(tail) * (3600 / intervalSeconds);
  const netGrowthMb = tail.length >= 2 ? tail[tail.length - 1] - tail[0] : 0;
  return {
    workingSet: {
      count: ws.length,
      p50Mb: round3(rank(sortedWs, 0.5)),
      p95Mb: round3(rank(sortedWs, 0.95)),
      peakMb: round3(sortedWs[sortedWs.length - 1]),
      meanMb: round3(meanOf(ws)),
      growthMb: round3(ws[ws.length - 1] - ws[0]),
    },
    cpuSingleCore: {
      meanPercent: round3(meanOf(cpuSingle)),
      p50Percent: round3(rank(sortedCpuSingle, 0.5)),
      p95Percent: round3(rank(sortedCpuSingle, 0.95)),
      peakPercent: round3(sortedCpuSingle[sortedCpuSingle.length - 1]),
    },
    cpuTotal: {
      meanPercent: round3(meanOf(cpuTotal)),
      p50Percent: round3(rank(sortedCpuTotal, 0.5)),
      p95Percent: round3(rank(sortedCpuTotal, 0.95)),
      peakPercent: round3(sortedCpuTotal[sortedCpuTotal.length - 1]),
    },
    handles: {
      p50: rank(sortedHandles, 0.5),
      p95: rank(sortedHandles, 0.95),
      peak: sortedHandles[sortedHandles.length - 1],
    },
    threads: {
      p50: rank(sortedThreads, 0.5),
      p95: rank(sortedThreads, 0.95),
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

/** Validate a soak report. Returns `{ ok, errors }`; never throws. */
export function validateSoakReport(report) {
  const errors = [];
  const fail = (message) => errors.push(message);
  if (report === null || typeof report !== "object" || Array.isArray(report)) {
    return { ok: false, errors: ["report must be an object"] };
  }
  checkCommonHeader(report, fail);
  if (report.kind !== SUITE_KIND_SOAK) {
    fail(`kind must be ${SUITE_KIND_SOAK}`);
  }
  if (report.preregistered !== null && typeof report.preregistered === "object") {
    checkFrozenThresholds(report.preregistered.thresholds, "preregistered.thresholds", fail);
  }
  const target = report.target;
  if (target === null || typeof target !== "object") {
    fail("target must be an object");
  } else {
    if (!isNonEmptyString(target.kind)) {
      fail("target.kind must be a non-empty string");
    }
    if (!isNonEmptyString(target.description)) {
      fail("target.description must be a non-empty string");
    }
  }
  const sampler = report.sampler;
  let validSamples = false;
  let allTimestampsValid = false;
  if (sampler === null || typeof sampler !== "object") {
    fail("sampler must be an object");
  } else {
    if (
      !Number.isInteger(sampler.intervalSeconds) ||
      sampler.intervalSeconds < PREREGISTERED.soakMinIntervalSeconds ||
      sampler.intervalSeconds > PREREGISTERED.soakMaxIntervalSeconds
    ) {
      fail(
        `sampler.intervalSeconds must be an integer between ${PREREGISTERED.soakMinIntervalSeconds} and ${PREREGISTERED.soakMaxIntervalSeconds}`,
      );
    } else if (
      report.preregistered !== null &&
      typeof report.preregistered === "object" &&
      report.preregistered.intervalSeconds !== sampler.intervalSeconds
    ) {
      fail("preregistered.intervalSeconds must match sampler.intervalSeconds");
    }
    if (!Number.isInteger(sampler.sampleCount) || sampler.sampleCount < 1) {
      fail("sampler.sampleCount must be a positive integer");
    }
    if (!Array.isArray(sampler.samples) || sampler.samples.length !== sampler.sampleCount) {
      fail("sampler.samples must be an array whose length equals sampleCount");
    } else {
      let allNumeric = sampler.samples.length > 0;
      let timestampsOk = sampler.samples.length > 0;
      sampler.samples.forEach((sample, index) => {
        if (sample === null || typeof sample !== "object") {
          fail(`sampler.samples[${index}] must be an object`);
          allNumeric = false;
          timestampsOk = false;
          return;
        }
        if (sample.index !== index + 1) {
          fail(`sampler.samples[${index}].index must be ${index + 1}`);
        }
        if (!Number.isFinite(sample.atMs) || sample.atMs < 0) {
          fail(`sampler.samples[${index}].atMs must be a non-negative number`);
          timestampsOk = false;
        }
        if (!Number.isFinite(sample.wallMs) || sample.wallMs < 0) {
          fail(`sampler.samples[${index}].wallMs must be a non-negative number`);
          timestampsOk = false;
        } else if (index === 0 && sample.wallMs !== 0) {
          fail("sampler.samples[0].wallMs must be 0");
          timestampsOk = false;
        } else if (
          index > 0 &&
          timestampsOk &&
          sample.anomaly === null &&
          Math.abs(sample.atMs - (sampler.samples[index - 1].atMs + sample.wallMs)) > 1
        ) {
          fail(`sampler.samples[${index}].atMs must match previous atMs + wallMs`);
          timestampsOk = false;
        }
        if (!Number.isFinite(sample.workingSetMb) || sample.workingSetMb <= 0) {
          fail(`sampler.samples[${index}].workingSetMb must be a positive number`);
          allNumeric = false;
        }
        if (!Number.isFinite(sample.cpuSingleCorePercent) || sample.cpuSingleCorePercent < 0) {
          fail(`sampler.samples[${index}].cpuSingleCorePercent must be a non-negative number`);
          allNumeric = false;
        }
        if (!Number.isFinite(sample.cpuTotalPercent) || sample.cpuTotalPercent < 0) {
          fail(`sampler.samples[${index}].cpuTotalPercent must be a non-negative number`);
          allNumeric = false;
        }
        if (!Number.isInteger(sample.handles) || sample.handles < 0) {
          fail(`sampler.samples[${index}].handles must be a non-negative integer`);
          allNumeric = false;
        }
        if (!Number.isInteger(sample.threads) || sample.threads < 0) {
          fail(`sampler.samples[${index}].threads must be a non-negative integer`);
          allNumeric = false;
        }
        if (!Number.isInteger(sample.processCount) || sample.processCount < 1) {
          fail(`sampler.samples[${index}].processCount must be a positive integer`);
        }
        if (sample.anomaly !== null && !isNonEmptyString(sample.anomaly)) {
          fail(`sampler.samples[${index}].anomaly must be null or a non-empty string`);
        }
      });
      allTimestampsValid = timestampsOk;
      validSamples = allNumeric && Number.isInteger(sampler.intervalSeconds) && sampler.intervalSeconds >= 1;
    }
  }
  const duration = report.duration;
  if (duration === null || typeof duration !== "object" || Array.isArray(duration)) {
    fail("duration must be an object");
  } else {
    let parsedRequestedMs = null;
    if (!isNonEmptyString(duration.requested)) {
      fail("duration.requested must be a non-empty string");
    } else {
      try {
        parsedRequestedMs = parseDurationMs(duration.requested);
      } catch {
        fail(`duration.requested is invalid: ${duration.requested}`);
      }
    }
    if (!Number.isFinite(duration.requestedMs) || duration.requestedMs <= 0) {
      fail("duration.requestedMs must be a positive number");
    } else if (parsedRequestedMs !== null && duration.requestedMs !== parsedRequestedMs) {
      fail(`duration.requestedMs must match parsed duration.requested (${parsedRequestedMs})`);
    }
    if (!Number.isInteger(duration.plannedSamples) || duration.plannedSamples < 1) {
      fail("duration.plannedSamples must be a positive integer");
    } else if (
      parsedRequestedMs !== null &&
      Number.isInteger(sampler?.intervalSeconds) &&
      sampler.intervalSeconds >= 1
    ) {
      const expectedPlanned = Math.max(
        1,
        Math.floor(parsedRequestedMs / (sampler.intervalSeconds * 1000)),
      );
      if (duration.plannedSamples !== expectedPlanned) {
        fail(`duration.plannedSamples must equal ${expectedPlanned}`);
      }
      if (
        report.preregistered !== null &&
        typeof report.preregistered === "object" &&
        report.preregistered.runs !== expectedPlanned
      ) {
        fail(`preregistered.runs must equal duration.plannedSamples (${expectedPlanned})`);
      }
    }
    if (!Number.isFinite(duration.executedMs) || duration.executedMs < 0) {
      fail("duration.executedMs must be a non-negative number");
    } else if (allTimestampsValid && Array.isArray(sampler?.samples) && sampler.samples.length > 0) {
      const lastAtMs = sampler.samples[sampler.samples.length - 1].atMs;
      const maxOverheadMs = Math.max(
        60_000,
        (sampler.intervalSeconds ?? PREREGISTERED.soakIntervalSeconds) *
          1000 *
          PREREGISTERED.soakClockGapFactor,
      );
      if (duration.executedMs < lastAtMs) {
        fail(`duration.executedMs (${duration.executedMs}) must be >= last sample atMs (${lastAtMs})`);
      } else if (duration.executedMs > lastAtMs + maxOverheadMs) {
        fail(
          `duration.executedMs (${duration.executedMs}) exceeds last sample atMs (${lastAtMs}) by more than ${maxOverheadMs}ms`,
        );
      }
    }
  }
  const summary = report.summary;
  if (validSamples) {
    if (summary === null || typeof summary !== "object") {
      fail("summary must be an object");
    } else {
      const expected = recomputeSoakSummaryIndependently(sampler.samples, sampler.intervalSeconds);
      for (const key of ["count", "p50Mb", "p95Mb", "peakMb", "meanMb", "growthMb"]) {
        if (
          typeof summary.workingSet?.[key] !== "number" ||
          Math.abs(summary.workingSet[key] - expected.workingSet[key]) > 1e-6
        ) {
          fail(`summary.workingSet.${key} must equal the independently recomputed value`);
        }
      }
      for (const key of ["meanPercent", "p50Percent", "p95Percent", "peakPercent"]) {
        if (
          typeof summary.cpuSingleCore?.[key] !== "number" ||
          Math.abs(summary.cpuSingleCore[key] - expected.cpuSingleCore[key]) > 1e-6
        ) {
          fail(`summary.cpuSingleCore.${key} must equal the independently recomputed value`);
        }
        if (
          typeof summary.cpuTotal?.[key] !== "number" ||
          Math.abs(summary.cpuTotal[key] - expected.cpuTotal[key]) > 1e-6
        ) {
          fail(`summary.cpuTotal.${key} must equal the independently recomputed value`);
        }
      }
      for (const key of ["p50", "p95", "peak"]) {
        if (summary.handles?.[key] !== expected.handles[key]) {
          fail(`summary.handles.${key} must equal the independently recomputed value`);
        }
        if (summary.threads?.[key] !== expected.threads[key]) {
          fail(`summary.threads.${key} must equal the independently recomputed value`);
        }
      }
      if (
        summary.tail?.sampleCount !== expected.tail.sampleCount ||
        typeof summary.tail?.slopeMbPerHour !== "number" ||
        Math.abs(summary.tail.slopeMbPerHour - expected.tail.slopeMbPerHour) > 1e-6 ||
        typeof summary.tail?.netGrowthMb !== "number" ||
        Math.abs(summary.tail.netGrowthMb - expected.tail.netGrowthMb) > 1e-6 ||
        summary.tail?.monotonicLeak !== expected.tail.monotonicLeak
      ) {
        fail("summary.tail must equal the independently recomputed value");
      }
    }
  }
  const verdict = report.verdict;
  if (verdict === null || typeof verdict !== "object") {
    fail("verdict must be an object");
  } else {
    if (
      ![VERDICT_PASS, VERDICT_FAIL, VERDICT_INSUFFICIENT, VERDICT_UNQUALIFIED].includes(
        verdict.state,
      )
    ) {
      fail("verdict.state must be pass, fail, insufficient-data or unqualified");
    }
    if (!Array.isArray(verdict.violations)) {
      fail("verdict.violations must be an array");
    }
  }
  return { ok: errors.length === 0, errors };
}
