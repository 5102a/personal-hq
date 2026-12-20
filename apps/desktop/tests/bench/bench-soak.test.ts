import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  analyzeSoakReport,
  evaluateSoakVerdict,
  runBenchSoak,
  SoakRefusal,
  summarizeSoakSamples,
} from "../../scripts/bench-soak.mjs";
import { validateSoakReport, VERDICT_FAIL, VERDICT_PASS, VERDICT_UNQUALIFIED } from "../../scripts/bench-suite.mjs";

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
    workingSet: { count: 12, p50Mb: workingSetMb, p95Mb: workingSetMb, peakMb: workingSetMb, meanMb: workingSetMb },
    cpuSingleCore: { meanPercent: cpuPercent, p95Percent: cpuPercent },
    tail: { sampleCount: 2, slopeMbPerHour: 0, monotonicNonDecreasing: false },
  });

  it("passes inside the frozen provisional thresholds", () => {
    expect(evaluateSoakVerdict(summary(200, 0.2), { durationMs: 1_800_000 }).state).toBe(VERDICT_PASS);
  });

  it("fails above the memory and CPU thresholds", () => {
    expect(evaluateSoakVerdict(summary(450, 0.2), { durationMs: 1_800_000 }).state).toBe(VERDICT_FAIL);
    expect(evaluateSoakVerdict(summary(200, 2), { durationMs: 1_800_000 }).state).toBe(VERDICT_FAIL);
  });

  it("only gates the leak criterion on runs of 8h or longer", () => {
    const leaking = { ...summary(200, 0.2), tail: { sampleCount: 2, slopeMbPerHour: 5, monotonicNonDecreasing: true } };
    expect(evaluateSoakVerdict(leaking, { durationMs: 1_800_000 }).state).toBe(VERDICT_PASS);
    expect(evaluateSoakVerdict(leaking, { durationMs: 28_800_000 }).state).toBe(VERDICT_FAIL);
  });

  it("summarizes percentiles, peak and tail slope", () => {
    const samples = Array.from({ length: 10 }, (_, index) => ({
      workingSetMb: 100 + index,
      cpuSingleCorePercent: 0.1,
    }));
    const result = summarizeSoakSamples(samples, 5);
    // nearest-rank p50 over 10 samples is the 5th value, not the two-middle mean
    expect(result.workingSet.p50Mb).toBe(104);
    expect(result.workingSet.peakMb).toBe(109);
    expect(result.tail.sampleCount).toBe(2);
    expect(result.tail.slopeMbPerHour).toBeGreaterThan(0);
  });
});

describe("bench:soak analyze", () => {
  it("recomputes the summary and verdict read-only", async () => {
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
    expect(analysis.recomputedVerdict.state).toBe(report.verdict.state);
    expect(analysis.recomputedSummary.workingSet.p95Mb).toBe(report.summary.workingSet.p95Mb);
  });
});
