// @vitest-environment node
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  BENCH_SCHEMA,
  computePercentileStats,
  evaluateVerdict,
  EXIT_OK,
  EXIT_USAGE,
  EXIT_VIOLATION,
  parseDurationMs,
  PREREGISTERED,
  recomputePercentileStatsIndependently,
  S_STANDARD,
  THRESHOLDS,
  validateRenderReport,
  VERDICT_FAIL,
  VERDICT_INSUFFICIENT,
  VERDICT_PASS,
} from "../../scripts/bench-suite.mjs";
import { analyzeRenderReport, buildRenderReport } from "../../scripts/bench-render.mjs";
import { gatewayDelegationNotice } from "../../scripts/bench-gateway.mjs";
import { DEFAULT_VIEW_SOURCES } from "../../src/views/data/sources";
import { BENCH_S_STANDARD, buildBenchDataset, createBenchViewSources } from "./benchSources";

const DESKTOP_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const RENDER_SCRIPT = path.join(DESKTOP_ROOT, "scripts", "bench-render.mjs");
const GATEWAY_SCRIPT = path.join(DESKTOP_ROOT, "scripts", "bench-gateway.mjs");

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "phq-m2-05-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function makeSamples(count: number, durationMs: (index: number) => number, overrides = {}) {
  return Array.from({ length: count }, (_, offset) => ({
    index: offset + 1,
    durationMs: durationMs(offset + 1),
    ok: true,
    censored: false,
    missedRenders: 0,
    longTasks: 0,
    error: null,
    ...overrides,
  }));
}

const GIT = { head: "a".repeat(40), branch: "feat/m2-05-bench-suite", dirty: false };
const ENVIRONMENT = {
  os: "windows",
  osVersion: "Windows_NT 10.0.26300",
  arch: "x64",
  node: "v22.0.0",
  cpu: { model: "synthetic cpu", logicalCores: 16 },
  memoryGiB: 32,
};

function makeRaw(scenarios) {
  return {
    runs: PREREGISTERED.runs,
    timeoutMs: PREREGISTERED.renderTimeoutMs,
    longTaskMs: PREREGISTERED.longTaskMs,
    dataset: {
      name: S_STANDARD.name,
      seed: S_STANDARD.seed,
      counts: {
        bots: S_STANDARD.bots,
        projects: S_STANDARD.projects,
        workOrders: S_STANDARD.workOrders,
        traceEvents: S_STANDARD.traceEvents,
        logLines: S_STANDARD.logLines,
      },
      digest: "b".repeat(64),
    },
    scenarios,
  };
}

function makeReport(scenarios, runs = PREREGISTERED.runs) {
  return buildRenderReport(makeRaw(scenarios), {
    runs,
    git: GIT,
    environment: ENVIRONMENT,
    generatedAt: "2026-12-20T00:00:00.000Z",
    command: "node scripts/bench-render.mjs --out <evidence>",
  });
}

describe("bench-suite statistics", () => {
  it("uses nearest-rank percentiles for P50/P95/P99 and matches independent recomputation", () => {
    const values = [5, 1, 4, 2, 3, 9, 7, 6, 8, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20];
    const stats = computePercentileStats(values);
    expect(stats.count).toBe(20);
    expect(stats.minMs).toBe(1);
    expect(stats.maxMs).toBe(20);
    // nearest-rank P50 over 20 values is rank ceil(0.5 * 20) = 10th value (10), not two-middle mean 10.5
    expect(stats.p50Ms).toBe(10);
    expect(stats.p95Ms).toBe(19);
    expect(stats.p99Ms).toBe(20);
    expect(stats.percentileMethod).toBe("nearest-rank");
    expect(recomputePercentileStatsIndependently(values)).toEqual({
      count: 20,
      minMs: 1,
      maxMs: 20,
      p50Ms: 10,
      p95Ms: 19,
      p99Ms: 20,
      meanMs: 10.5,
    });
    expect(computePercentileStats([5, 1, 4, 2, 3]).p50Ms).toBe(3);
  });

  it("rejects empty and non-finite samples instead of silently dropping them", () => {
    expect(() => computePercentileStats([])).toThrow();
    expect(() => computePercentileStats([1, Number.NaN])).toThrow();
  });
});

describe("bench-suite verdict", () => {
  const scenario = (id, samples) => ({ id, samples, stats: computePercentileStats(samples.map((s) => s.durationMs)) });

  it("passes when every scenario is inside the frozen provisional thresholds", () => {
    const verdict = evaluateVerdict([
      scenario("open-bot-directory", makeSamples(20, () => 12)),
    ]);
    expect(verdict.state).toBe(VERDICT_PASS);
    expect(verdict.violations).toEqual([]);
  });

  it("fails on a p95 above the frozen threshold without relaxing it", () => {
    const verdict = evaluateVerdict([
      scenario("open-trace", makeSamples(20, (index) => (index >= 19 ? 1500 : 100))),
    ]);
    expect(verdict.state).toBe(VERDICT_FAIL);
    expect(verdict.violations.join(" ")).toContain("p95");
    expect(THRESHOLDS.kr22ViewSwitchP95Ms).toBe(200);
  });

  it("reports insufficient data instead of a pass when a scenario is short", () => {
    const verdict = evaluateVerdict([scenario("open-trace", makeSamples(19, () => 10))]);
    expect(verdict.state).toBe(VERDICT_INSUFFICIENT);
    expect(verdict.violations.join(" ")).toContain("pre-registered minimum");
    expect(evaluateVerdict([]).state).toBe(VERDICT_INSUFFICIENT);
  });

  it("fails when long-task sample share exceeds kr22LongTaskShareMax even if P95 is fast", () => {
    const withinBudget = makeSamples(20, () => 10);
    withinBudget[0] = { ...withinBudget[0], longTasks: 1 }; // 1/20 = 0.05 <= 0.05
    expect(evaluateVerdict([scenario("scroll-50k-logs", withinBudget)]).state).toBe(VERDICT_PASS);

    const overBudget = makeSamples(20, () => 10);
    overBudget[0] = { ...overBudget[0], longTasks: 1 };
    overBudget[1] = { ...overBudget[1], longTasks: 2 }; // 2/20 = 0.10 > 0.05
    const verdict = evaluateVerdict([scenario("scroll-50k-logs", overBudget)]);
    expect(verdict.state).toBe(VERDICT_FAIL);
    expect(verdict.violations.join(" ")).toContain("long task");
    expect(verdict.violations.join(" ")).toContain(String(THRESHOLDS.kr22LongTaskShareMax));
    const report = makeReport([{ id: "scroll-50k-logs", description: "d", samples: overBudget }]);
    expect(report.scenarios[0].longTaskCount).toBe(3);
    expect(report.verdict.state).toBe(VERDICT_FAIL);
    expect(validateRenderReport(report).ok).toBe(true);
  });

  it("counts failed, censored and missed-render samples as violations", () => {
    const samples = makeSamples(20, () => 10);
    samples[3] = { ...samples[3], ok: false, censored: true, durationMs: PREREGISTERED.renderTimeoutMs };
    samples[4] = { ...samples[4], missedRenders: 2 };
    const verdict = evaluateVerdict([scenario("stream-10hz", samples)]);
    expect(verdict.state).toBe(VERDICT_FAIL);
    expect(verdict.violations.join(" ")).toContain("failed or timed-out");
    expect(verdict.violations.join(" ")).toContain("missed renders");
  });
});

describe("bench-render report", () => {
  it("keeps a failed sample inside the distribution and still flags it", () => {
    const samples = makeSamples(20, (index) => index * 10);
    samples[19] = {
      ...samples[19],
      ok: false,
      censored: true,
      durationMs: PREREGISTERED.renderTimeoutMs,
      error: "exceeded pre-registered timeout",
    };
    const report = makeReport([{ id: "open-trace", description: "d", samples }]);
    expect(report.scenarios[0].sampleCount).toBe(20);
    expect(report.scenarios[0].failedCount).toBe(1);
    expect(report.scenarios[0].stats.count).toBe(20);
    expect(report.scenarios[0].stats.maxMs).toBe(PREREGISTERED.renderTimeoutMs);
    expect(report.verdict.state).toBe(VERDICT_FAIL);
    expect(validateRenderReport(report).ok).toBe(true);
  });

  it("rejects a report that dropped the failed sample", () => {
    const samples = makeSamples(19, (index) => index * 10);
    const report = makeReport([{ id: "open-trace", description: "d", samples }]);
    const validation = validateRenderReport(report);
    expect(validation.ok).toBe(false);
    expect(validation.errors.join(" ")).toContain("at least 20 samples");
  });

  it("rejects tampered statistics and a wrong frozen dataset", () => {
    const report = makeReport([
      { id: "open-bot-directory", description: "d", samples: makeSamples(20, () => 12) },
    ]);
    const tampered = { ...report, scenarios: [{ ...report.scenarios[0], stats: { ...report.scenarios[0].stats, p95Ms: 1 } }] };
    expect(validateRenderReport(tampered).ok).toBe(false);

    const wrongSeed = { ...report, dataset: { ...report.dataset, seed: 1 } };
    expect(validateRenderReport(wrongSeed).ok).toBe(false);

    const wrongCounts = {
      ...report,
      dataset: { ...report.dataset, counts: { ...report.dataset.counts, traceEvents: 100 } },
    };
    expect(validateRenderReport(wrongCounts).ok).toBe(false);

    const wrongTimeout = {
      ...report,
      preregistered: { ...report.preregistered, renderTimeoutMs: 99999 },
    };
    expect(validateRenderReport(wrongTimeout).ok).toBe(false);

    const wrongLongTaskMs = {
      ...report,
      preregistered: { ...report.preregistered, longTaskMs: 100 },
    };
    expect(validateRenderReport(wrongLongTaskMs).ok).toBe(false);

    const wrongThresholds = {
      ...report,
      preregistered: {
        ...report.preregistered,
        thresholds: { ...report.preregistered.thresholds, kr22ViewSwitchP95Ms: 999999 },
      },
    };
    expect(validateRenderReport(wrongThresholds).ok).toBe(false);

    const badSampleLongTasks = {
      ...report,
      scenarios: [
        {
          ...report.scenarios[0],
          samples: report.scenarios[0].samples.map((sample, index) =>
            index === 0 ? { ...sample, longTasks: "many" } : sample,
          ),
        },
      ],
    };
    expect(validateRenderReport(badSampleLongTasks).ok).toBe(false);

    const tamperedLongTaskCount = {
      ...report,
      scenarios: [{ ...report.scenarios[0], longTaskCount: 5 }],
    };
    expect(validateRenderReport(tamperedLongTaskCount).ok).toBe(false);

    const tamperedMissedCount = {
      ...report,
      scenarios: [{ ...report.scenarios[0], missedRenderCount: 3 }],
    };
    expect(validateRenderReport(tamperedMissedCount).ok).toBe(false);
  });

  it("always carries the Ref-Dev provisional markers and the component-level disclosure", () => {
    const report = makeReport([
      { id: "open-bot-directory", description: "d", samples: makeSamples(20, () => 12) },
    ]);
    expect(report.schema).toBe(BENCH_SCHEMA);
    expect(report.profile).toBe("ref-dev");
    expect(report.provisional).toBe(true);
    expect(report.notFormalRefStd).toBe(true);
    expect(report.measurement.level).toBe("component-jsdom");
    expect(report.measurement.frameTimingAvailable).toBe(false);
    expect(report.measurement.droppedFrames).toBeNull();
    expect(validateRenderReport(report).ok).toBe(true);
  });

  it("accepts a missed-render failure sample (ok=false, censored=false, missedRenders>0) and fails the verdict", () => {
    const samples = makeSamples(20, () => 15);
    samples[5] = {
      ...samples[5],
      ok: false,
      censored: false,
      missedRenders: 2,
      error: "2 missed renders",
    };
    const report = makeReport([{ id: "open-bot-directory", description: "d", samples }]);
    expect(report.scenarios[0].failedCount).toBe(1);
    expect(report.scenarios[0].missedRenderCount).toBe(2);
    expect(report.verdict.state).toBe(VERDICT_FAIL);
    expect(validateRenderReport(report).ok).toBe(true);
  });

  it("analyze recomputes the verdict without writing anything and sets ok=false on verdict mismatch", () => {
    const report = makeReport([
      { id: "open-bot-directory", description: "d", samples: makeSamples(20, () => 12) },
    ]);
    const analysis = analyzeRenderReport(report);
    expect(analysis.ok).toBe(true);
    expect(analysis.recomputedVerdict.state).toBe(VERDICT_PASS);
    expect(analysis.verdictMatches).toBe(true);

    const mismatched = {
      ...report,
      verdict: { state: VERDICT_FAIL, violations: ["forged"], checked: ["open-bot-directory"] },
    };
    const badAnalysis = analyzeRenderReport(mismatched);
    expect(badAnalysis.verdictMatches).toBe(false);
    expect(badAnalysis.ok).toBe(false);
    expect(badAnalysis.errors.join(" ")).toContain("verdict");
  });

  it("CLI --analyze enforces exit codes for pass (0), fail/insufficient/mismatch (1) and bad args (2)", () => {
    const dir = makeTempDir();
    const passPath = path.join(dir, "pass.json");
    const failPath = path.join(dir, "fail.json");
    const insufficientPath = path.join(dir, "insufficient.json");
    const tamperedVerdictPath = path.join(dir, "tampered-verdict.json");

    const passReport = makeReport([
      { id: "open-bot-directory", description: "d", samples: makeSamples(20, () => 12) },
    ]);
    const failReport = makeReport([
      { id: "open-trace", description: "d", samples: makeSamples(20, () => 500) },
    ]);
    const insufficientReport = makeReport([]);
    const tamperedVerdict = { ...passReport, verdict: { state: VERDICT_FAIL, violations: ["fake"], checked: [] } };

    writeFileSync(passPath, JSON.stringify(passReport), "utf8");
    writeFileSync(failPath, JSON.stringify(failReport), "utf8");
    writeFileSync(insufficientPath, JSON.stringify(insufficientReport), "utf8");
    writeFileSync(tamperedVerdictPath, JSON.stringify(tamperedVerdict), "utf8");

    const runCli = (args: string[]) =>
      spawnSync(process.execPath, [RENDER_SCRIPT, ...args], {
        cwd: DESKTOP_ROOT,
        encoding: "utf8",
        windowsHide: true,
      });

    expect(runCli(["--analyze", passPath]).status).toBe(EXIT_OK);
    expect(runCli(["--analyze", failPath]).status).toBe(EXIT_VIOLATION);
    expect(runCli(["--analyze", insufficientPath]).status).toBe(EXIT_VIOLATION);
    expect(runCli(["--analyze", tamperedVerdictPath]).status).toBe(EXIT_VIOLATION);
    expect(runCli(["--unknown-flag"]).status).toBe(EXIT_USAGE);
    expect(runCli(["--out", path.join(DESKTOP_ROOT, "inside-repo.json")]).status).toBe(EXIT_USAGE);
  }, 20_000);
});

describe("frozen S-Standard dataset", () => {
  it("is reproducible from the seed and matches the frozen counts", () => {
    const first = buildBenchDataset();
    const second = buildBenchDataset();
    expect(first.digest).toBe(second.digest);
    expect(first.bots).toHaveLength(BENCH_S_STANDARD.bots);
    expect(first.projects.projects).toHaveLength(BENCH_S_STANDARD.projects);
    expect(first.sessions).toHaveLength(BENCH_S_STANDARD.workOrders);
    expect(first.traceEvents).toHaveLength(BENCH_S_STANDARD.traceEvents);
    expect(first.logLines).toHaveLength(BENCH_S_STANDARD.logLines);
    expect(buildBenchDataset(1).digest).not.toBe(first.digest);
  });

  it("keeps production DEFAULT_VIEW_SOURCES unavailable after the bench injection", async () => {
    const sources = createBenchViewSources(buildBenchDataset());
    expect(sources.bots.available).toBe(true);
    for (const key of ["pipelines", "sessions", "logs", "traces", "bots"] as const) {
      expect(DEFAULT_VIEW_SOURCES[key].available).toBe(false);
      expect(DEFAULT_VIEW_SOURCES[key].unavailableReason.length).toBeGreaterThan(0);
    }
    await expect(DEFAULT_VIEW_SOURCES.pipelines.list({ scope: { factoryId: "f", projectId: "p" } })).rejects.toThrow();
    await expect(DEFAULT_VIEW_SOURCES.sessions.list(null)).rejects.toThrow();
    await expect(DEFAULT_VIEW_SOURCES.sessions.detail("wo-0001")).rejects.toThrow();
    await expect(DEFAULT_VIEW_SOURCES.bots.list()).rejects.toThrow();
    await expect(DEFAULT_VIEW_SOURCES.logs.load({ sessionId: "s", afterSeq: null })).rejects.toThrow();
    await expect(DEFAULT_VIEW_SOURCES.traces.load({ scope: null, afterSeq: null })).rejects.toThrow();
  });
});

describe("bench:gateway delegation", () => {
  it("delegates to the Software Factory benchmark and implements nothing here", () => {
    const notice = gatewayDelegationNotice();
    expect(notice.delegated).toBe(true);
    expect(notice.implementedHere).toBe(false);
    expect(notice.script).toBe("apps/software-factory/scripts/gateway-bench.mjs");
    expect(notice.doc).toBe("apps/software-factory/docs/GATEWAY-BENCH-REFDEV.md");
    expect(notice.command).toContain("apps/software-factory");

    const cli = spawnSync(process.execPath, [GATEWAY_SCRIPT], {
      cwd: DESKTOP_ROOT,
      encoding: "utf8",
      windowsHide: true,
    });
    expect(cli.status).toBe(EXIT_OK);
    const parsed = JSON.parse(cli.stdout);
    expect(parsed.delegated).toBe(true);
    expect(parsed.implementedHere).toBe(false);
  }, 15_000);
});

describe("duration parsing", () => {
  it("accepts the documented smoke and long-run durations", () => {
    expect(parseDurationMs("30m")).toBe(1_800_000);
    expect(parseDurationMs("8h")).toBe(28_800_000);
    expect(parseDurationMs("72h")).toBe(259_200_000);
    expect(() => parseDurationMs("30")).toThrow();
    expect(() => parseDurationMs("0m")).toThrow();
  });
});

describe("evidence location", () => {
  it("refuses to write evidence inside a git working tree", async () => {
    const { assertNotInsideGitWorktree } = await import("../../scripts/bench-suite.mjs");
    const repoRoot = path.resolve(process.cwd(), "..", "..");
    expect(() => assertNotInsideGitWorktree(path.join(repoRoot, "evidence.json"))).toThrow();
    const outside = makeTempDir();
    expect(() => assertNotInsideGitWorktree(path.join(outside, "evidence.json"))).not.toThrow();
    expect(existsSync(outside)).toBe(true);
  });
});
