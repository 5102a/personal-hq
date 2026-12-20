// @vitest-environment node
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  analyzeSoakReport,
  evaluateSoakVerdict,
  runBenchSoak,
  SoakRefusal,
  summarizeSoakSamples,
} from "../../scripts/bench-soak.mjs";
import {
  EXIT_OK,
  EXIT_REFUSED,
  EXIT_USAGE,
  EXIT_VIOLATION,
  isMonotonicLeak,
  validateSoakReport,
  VERDICT_FAIL,
  VERDICT_INSUFFICIENT,
  VERDICT_PASS,
  VERDICT_UNQUALIFIED,
} from "../../scripts/bench-suite.mjs";

const DESKTOP_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SOAK_SCRIPT = path.join(DESKTOP_ROOT, "scripts", "bench-soak.mjs");

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "phq-m2-05-soak-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

const GIT = { head: "c".repeat(40), branch: "feat/m2-05-bench-suite", dirty: false };
const ENVIRONMENT = {
  os: "windows",
  osVersion: "Windows_NT 10.0.26300",
  arch: "x64",
  node: "v22.0.0",
  cpu: { model: "synthetic cpu", logicalCores: 8 },
  memoryGiB: 32,
};

/** Virtual clock + fake process tree so no real process is ever sampled. */
function makeHarness(options = {}) {
  const state = { clock: 1_000_000, cpuTime100ns: 0, calls: 0 };
  const workingSetBytes = options.workingSetBytes ?? 200 * 1024 * 1024;
  const cpuSecondsPerSample = options.cpuSecondsPerSample ?? 0.01;
  const sampleTree = () => {
    state.calls += 1;
    state.cpuTime100ns += Math.round(cpuSecondsPerSample * 1e7);
    return [
      {
        pid: 4242,
        parentPid: 1,
        workingSetBytes,
        kernelTime100ns: Math.floor(state.cpuTime100ns / 2),
        userTime100ns: Math.ceil(state.cpuTime100ns / 2),
        handles: 512,
        threads: 24,
      },
    ];
  };
  return {
    state,
    now: () => state.clock,
    sleep: async (ms) => {
      state.clock += ms;
    },
    sampleTree,
  };
}

describe("bench:soak default refusal", () => {
  it("refuses without the visible-window opt-in, creates no process and writes no report", async () => {
    const out = path.join(makeTempDir(), "soak.json");
    const harness = makeHarness();
    const previous = process.env.PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW;
    delete process.env.PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW;
    try {
      await expect(
        runBenchSoak({
          out,
          duration: "1m",
          sampleTree: harness.sampleTree,
          sleep: harness.sleep,
          now: harness.now,
          git: GIT,
          environment: ENVIRONMENT,
        }),
      ).rejects.toBeInstanceOf(SoakRefusal);
      expect(harness.state.calls).toBe(0);
      expect(existsSync(out)).toBe(false);
    } finally {
      if (previous !== undefined) {
        process.env.PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW = previous;
      }
    }
  });

  it("refuses before it even looks at the other arguments", async () => {
    const previous = process.env.PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW;
    delete process.env.PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW;
    try {
      await expect(runBenchSoak({})).rejects.toBeInstanceOf(SoakRefusal);
    } finally {
      if (previous !== undefined) {
        process.env.PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW = previous;
      }
    }
  });

  it("CLI default run exits 3 without opt-in and writes no report", () => {
    const out = path.join(makeTempDir(), "should-not-exist.json");
    const env = { ...process.env };
    delete env.PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW;
    const cli = spawnSync(process.execPath, [SOAK_SCRIPT, "--out", out], {
      cwd: DESKTOP_ROOT,
      encoding: "utf8",
      windowsHide: true,
      env,
    });
    expect(cli.status).toBe(EXIT_REFUSED);
    expect(cli.stderr).toContain("PERSONAL_HQ_M1_07_ALLOW_VISIBLE_WINDOW");
    expect(existsSync(out)).toBe(false);
  }, 15_000);

  it("rejects an unknown target and an out-of-range interval", async () => {
    await expect(runBenchSoak({ target: "elsewhere" })).rejects.toThrow("--target");
    await expect(
      runBenchSoak({ target: "self", intervalSeconds: 30, out: "x" }),
    ).rejects.toThrow("--interval");
  });
});

describe("bench:soak sampler", () => {
  it("samples the whole process tree and writes a valid report", async () => {
    const out = path.join(makeTempDir(), "soak.json");
    const harness = makeHarness();
    const { report } = await runBenchSoak({
      target: "self",
      duration: "1m",
      intervalSeconds: 5,
      out,
      sampleTree: harness.sampleTree,
      sleep: harness.sleep,
      now: harness.now,
      git: GIT,
      environment: ENVIRONMENT,
    });
    expect(report.kind).toBe("soak");
    expect(report.profile).toBe("ref-dev");
    expect(report.provisional).toBe(true);
    expect(report.notFormalRefStd).toBe(true);
    expect(report.target.kind).toBe("self");
    expect(report.sampler.sampleCount).toBe(12);
    expect(report.sampler.samples).toHaveLength(12);
    expect(report.sampler.samples[0].cpuSingleCorePercent).toBe(0);
    expect(report.sampler.samples[1].cpuSingleCorePercent).toBeGreaterThan(0);
    expect(report.summary.workingSet.p95Mb).toBeGreaterThan(0);
    expect(validateSoakReport(report).ok).toBe(true);
    expect(existsSync(out)).toBe(true);
    expect(JSON.parse(readFileSync(out, "utf8")).kind).toBe("soak");
  });

  it("marks the run unqualified when the root process disappears mid-run", async () => {
    const out = path.join(makeTempDir(), "soak.json");
    const harness = makeHarness();
    let calls = 0;
    const { report } = await runBenchSoak({
      target: "self",
      duration: "1m",
      out,
      sampleTree: () => {
        calls += 1;
        return calls <= 3 ? harness.sampleTree() : [];
      },
      sleep: harness.sleep,
      now: harness.now,
      git: GIT,
      environment: ENVIRONMENT,
    });
    expect(report.sampler.sampleCount).toBe(3);
    expect(report.verdict.state).toBe(VERDICT_UNQUALIFIED);
    expect(report.verdict.violations.join(" ")).toContain("root process");
  });

  it("tracks per-PID CPU deltas so exited child processes never produce negative CPU", async () => {
    const out = path.join(makeTempDir(), "soak-child-exit.json");
    const state = { clock: 1_000_000, calls: 0 };
    const { report } = await runBenchSoak({
      target: "self",
      duration: "25s",
      intervalSeconds: 5,
      out,
      sampleTree: () => {
        state.calls += 1;
        const root = {
          pid: 4242,
          parentPid: 1,
          workingSetBytes: 150 * 1024 * 1024,
          kernelTime100ns: state.calls * 100_000,
          userTime100ns: state.calls * 100_000,
          handles: 500,
          threads: 20,
        };
        if (state.calls === 2) {
          // A short-lived child with large historical CPU exits before sample 3.
          return [
            root,
            {
              pid: 9999,
              parentPid: 4242,
              workingSetBytes: 20 * 1024 * 1024,
              kernelTime100ns: 5_000_000,
              userTime100ns: 5_000_000,
              handles: 100,
              threads: 4,
            },
          ];
        }
        return [root];
      },
      sleep: async (ms) => {
        state.clock += ms;
      },
      now: () => state.clock,
      git: GIT,
      environment: ENVIRONMENT,
    });
    expect(report.sampler.samples.every((sample) => sample.cpuSingleCorePercent >= 0)).toBe(true);
    expect(report.sampler.samples.every((sample) => sample.cpuTotalPercent >= 0)).toBe(true);
    expect(validateSoakReport(report).ok).toBe(true);
  });

  it("marks the run unqualified on a clock gap instead of stitching two segments", async () => {
    const out = path.join(makeTempDir(), "soak.json");
    const harness = makeHarness();
    let calls = 0;
    const { report } = await runBenchSoak({
      target: "self",
      duration: "1m",
      out,
      sampleTree: harness.sampleTree,
      sleep: async (ms) => {
        calls += 1;
        harness.state.clock += calls === 4 ? ms * 10 : ms;
      },
      now: harness.now,
      git: GIT,
      environment: ENVIRONMENT,
    });
    expect(report.verdict.state).toBe(VERDICT_UNQUALIFIED);
    expect(report.verdict.violations.join(" ")).toContain("exceeds");
  });
});

describe("bench:soak verdict", () => {
  const summary = (workingSetMb, cpuPercent) => ({
    workingSet: {
      count: 12,
      p50Mb: workingSetMb,
      p95Mb: workingSetMb,
      peakMb: workingSetMb,
      meanMb: workingSetMb,
      growthMb: 0,
    },
    cpuSingleCore: { meanPercent: cpuPercent, p50Percent: cpuPercent, p95Percent: cpuPercent, peakPercent: cpuPercent },
    cpuTotal: { meanPercent: cpuPercent / 8, p50Percent: cpuPercent / 8, p95Percent: cpuPercent / 8, peakPercent: cpuPercent / 8 },
    tail: { sampleCount: 2, slopeMbPerHour: 0, netGrowthMb: 0, monotonicLeak: false },
  });

  it("passes inside the frozen provisional thresholds", () => {
    expect(evaluateSoakVerdict(summary(200, 0.2), { durationMs: 1_800_000 }).state).toBe(VERDICT_PASS);
  });

  it("reports insufficient-data when summary is missing", () => {
    expect(evaluateSoakVerdict(null, { durationMs: 1_800_000 }).state).toBe(VERDICT_INSUFFICIENT);
  });

  it("fails above the memory and CPU thresholds", () => {
    expect(evaluateSoakVerdict(summary(450, 0.2), { durationMs: 1_800_000 }).state).toBe(VERDICT_FAIL);
    expect(evaluateSoakVerdict(summary(200, 2), { durationMs: 1_800_000 }).state).toBe(VERDICT_FAIL);
  });

  it("only gates the leak criterion on runs of 8h or longer", () => {
    const leaking = {
      ...summary(200, 0.2),
      tail: { sampleCount: 2, slopeMbPerHour: 5, netGrowthMb: 10, monotonicLeak: true },
    };
    expect(evaluateSoakVerdict(leaking, { durationMs: 1_800_000 }).state).toBe(VERDICT_PASS);
    expect(evaluateSoakVerdict(leaking, { durationMs: 28_800_000 }).state).toBe(VERDICT_FAIL);
  });

  it("does not flag flat or shrinking tails as a monotonic leak", () => {
    expect(isMonotonicLeak([159.688, 159.68], 0.5)).toBe(false);
    expect(isMonotonicLeak([200, 200, 200], 0.5)).toBe(false);
    expect(isMonotonicLeak([200, 200.2, 200.3], 0.5)).toBe(false);
    expect(isMonotonicLeak([200, 201, 202.5], 0.5)).toBe(true);
  });

  it("summarizes percentiles, peak, total-core CPU, handles/threads and tail slope", () => {
    const samples = Array.from({ length: 10 }, (_, index) => ({
      wallMs: index === 0 ? 0 : 5000,
      workingSetMb: 100 + index,
      cpuSingleCorePercent: index === 0 ? 0 : 0.4,
      cpuTotalPercent: index === 0 ? 0 : 0.05,
      handles: 500 + index,
      threads: 20 + index,
    }));
    const result = summarizeSoakSamples(samples, 5);
    // nearest-rank p50 over 10 samples is the 5th value, not the two-middle mean
    expect(result.workingSet.p50Mb).toBe(104);
    expect(result.workingSet.peakMb).toBe(109);
    expect(result.workingSet.growthMb).toBe(9);
    // first sample (wallMs=0) is excluded from CPU delta average
    expect(result.cpuSingleCore.meanPercent).toBe(0.4);
    expect(result.cpuTotal.meanPercent).toBe(0.05);
    expect(result.handles.peak).toBe(509);
    expect(result.threads.peak).toBe(29);
    expect(result.tail.sampleCount).toBe(2);
    expect(result.tail.slopeMbPerHour).toBeGreaterThan(0);
    expect(result.tail.monotonicLeak).toBe(true);
  });
});

describe("bench:soak analyze", () => {
  it("recomputes the summary and verdict read-only and catches tampered summaries, handles/threads, duration and verdict text", async () => {
    const out = path.join(makeTempDir(), "soak.json");
    const harness = makeHarness();
    const { report } = await runBenchSoak({
      target: "self",
      duration: "1m",
      out,
      sampleTree: harness.sampleTree,
      sleep: harness.sleep,
      now: harness.now,
      git: GIT,
      environment: ENVIRONMENT,
    });
    const analysis = analyzeSoakReport(report);
    expect(analysis.ok).toBe(true);
    expect(analysis.verdictMatches).toBe(true);
    expect(analysis.recomputedVerdict.state).toBe(report.verdict.state);
    expect(analysis.recomputedSummary.workingSet.p95Mb).toBe(report.summary.workingSet.p95Mb);

    const tampered = {
      ...report,
      summary: {
        ...report.summary,
        workingSet: { ...report.summary.workingSet, p95Mb: 1 },
      },
    };
    expect(validateSoakReport(tampered).ok).toBe(false);
    expect(analyzeSoakReport(tampered).ok).toBe(false);

    const tamperedHandles = {
      ...report,
      summary: {
        ...report.summary,
        handles: { ...report.summary.handles, peak: 999999 },
      },
    };
    expect(validateSoakReport(tamperedHandles).ok).toBe(false);

    const tamperedThreads = {
      ...report,
      summary: {
        ...report.summary,
        threads: { ...report.summary.threads, peak: 999999 },
      },
    };
    expect(validateSoakReport(tamperedThreads).ok).toBe(false);

    const tamperedThresholds = {
      ...report,
      preregistered: {
        ...report.preregistered,
        thresholds: { ...report.preregistered.thresholds, kr23IdleMemoryP95Mb: 99999 },
      },
    };
    expect(validateSoakReport(tamperedThresholds).ok).toBe(false);

    // P2-2: tampering duration.executedMs downward cannot bypass the >=8h leak gate
    const leakingSamples = report.sampler.samples.map((sample, index) => ({
      ...sample,
      atMs: index === 0 ? 5000 : index * 3_600_000,
      wallMs: index === 0 ? 0 : index === 1 ? 3_595_000 : 3_600_000,
      workingSetMb: 100 + index * 2,
    }));
    const leakingReport = {
      ...report,
      duration: { ...report.duration, executedMs: 60_000 },
      sampler: { ...report.sampler, samples: leakingSamples },
      summary: summarizeSoakSamples(leakingSamples, report.sampler.intervalSeconds),
      verdict: { state: VERDICT_PASS, violations: [] },
    };
    const leakValidation = validateSoakReport(leakingReport);
    expect(leakValidation.ok).toBe(false);
    expect(leakValidation.errors.join(" ")).toContain("duration.executedMs");
    const leakAnalysis = analyzeSoakReport(leakingReport);
    expect(leakAnalysis.ok).toBe(false);
    expect(leakAnalysis.recomputedVerdict.state).toBe(VERDICT_FAIL);
    expect(leakAnalysis.verdictMatches).toBe(false);

    // P2-2: verdictMatches compares full violation text, not just length
    const highMemHarness = makeHarness({ workingSetBytes: 500 * 1024 * 1024 });
    const highMemOut = path.join(makeTempDir(), "high-mem.json");
    const { report: highMemReport } = await runBenchSoak({
      target: "self",
      duration: "1m",
      out: highMemOut,
      sampleTree: highMemHarness.sampleTree,
      sleep: highMemHarness.sleep,
      now: highMemHarness.now,
      git: GIT,
      environment: ENVIRONMENT,
    });
    expect(highMemReport.verdict.state).toBe(VERDICT_FAIL);
    expect(highMemReport.verdict.violations).toHaveLength(1);
    const alteredTextReport = {
      ...highMemReport,
      verdict: { state: VERDICT_FAIL, violations: ["completely different violation text"] },
    };
    const alteredAnalysis = analyzeSoakReport(alteredTextReport);
    expect(alteredAnalysis.verdictMatches).toBe(false);
    expect(alteredAnalysis.ok).toBe(false);

    const runCli = (args: string[]) =>
      spawnSync(process.execPath, [SOAK_SCRIPT, ...args], {
        cwd: DESKTOP_ROOT,
        encoding: "utf8",
        windowsHide: true,
      });

    expect(runCli(["--analyze", out]).status).toBe(EXIT_OK);
    const tamperedPath = path.join(makeTempDir(), "tampered.json");
    writeFileSync(tamperedPath, JSON.stringify(tampered), "utf8");
    expect(runCli(["--analyze", tamperedPath]).status).toBe(EXIT_VIOLATION);
    expect(runCli(["--target", "self", "--unknown"]).status).toBe(EXIT_USAGE);
  }, 20_000);
});
