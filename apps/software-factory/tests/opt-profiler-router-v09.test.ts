import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  assertDataReadinessForActivation,
  evaluateDataReadiness,
  formatReadinessBucket,
  isBucketReady,
} from "../src/optimization/readiness.js";
import {
  buildCapabilityProfiles,
  loadCapabilityProfiles,
  resolveCapabilityProfilesPath,
} from "../src/optimization/profiler.js";
import { rankTargetsDynamically } from "../src/optimization/router.js";
import { GlobalPoolRuntime, providerModelKey } from "../src/runtime/pool-runtime.js";
import type { TraceDetail } from "../src/trace/api.js";
import type { TraceEvent } from "../src/trace/model.js";
import { projectTrace } from "../src/trace/project.js";

function makeTraceEvent(
  runId: string,
  seq: number,
  overrides: Partial<TraceEvent> = {}
): TraceEvent {
  const ts = new Date(Date.parse("2026-06-01T00:00:00.000Z") + seq * 1000).toISOString();
  return {
    factoryId: "demo-factory",
    projectId: "proj-alpha",
    pipelineId: "feature-build",
    specId: "spec-real-1",
    runId,
    traceId: `trace:${runId}`,
    seq,
    eventId: `${runId}:${seq}`,
    ts,
    occurredAt: ts,
    source: "engine",
    kind: "run",
    spanId: "run",
    type: "run.created",
    status: "running",
    ...overrides,
  };
}

function makeTraceDetail(
  runId: string,
  events: TraceEvent[],
  summaryOverrides: Partial<TraceDetail["summary"]> = {},
  coverageOverrides: Partial<TraceDetail["coverage"]> = {}
): TraceDetail {
  const projection = projectTrace(events);
  const coverage: TraceDetail["coverage"] = {
    legacy: false,
    gaps: projection.gaps,
    issues: [...projection.issues],
    pending: 0,
    lastSeq: projection.seq,
    complete: projection.gaps.length === 0 && projection.issues.length === 0,
    ...coverageOverrides,
  };
  return {
    summary: {
      factoryId: "demo-factory",
      projectId: "proj-alpha",
      pipelineId: "feature-build",
      specId: "spec-real-1",
      runId,
      traceId: `trace:${runId}`,
      startedAt: events[0]?.occurredAt ?? "2026-06-01T00:00:00.000Z",
      updatedAt: projection.ts ?? "2026-06-01T00:00:10.000Z",
      status: projection.status,
      local: projection.local,
      delivery: projection.delivery,
      live: projection.live,
      coverage,
      ...summaryOverrides,
    },
    coverage,
    events,
    projection,
  };
}

function makeRealTrace(
  runId: string,
  opts: {
    role?: string;
    pipelineId?: string;
    providerId?: string;
    model?: string;
    specId?: string;
    complete?: boolean;
    durationMs?: number;
    costUsd?: number;
  } = {}
): TraceDetail {
  const role = opts.role ?? "builder";
  const providerId = opts.providerId ?? "codex";
  const model = opts.model ?? "gpt-6.3-astra";
  const pipelineId = opts.pipelineId ?? "feature-build";
  const specId = opts.specId ?? "spec-real-1";
  const events: TraceEvent[] = [
    makeTraceEvent(runId, 1, { pipelineId, specId, type: "run.created", status: "running" }),
    makeTraceEvent(runId, 2, {
      pipelineId,
      specId,
      kind: "agent",
      spanId: `agent:${role}:1`,
      parentSpanId: "run",
      role,
      providerId,
      model,
      stage: "build",
      type: "agent.started",
      status: "running",
    }),
    makeTraceEvent(runId, 3, {
      pipelineId,
      specId,
      kind: "agent",
      spanId: `agent:${role}:1`,
      parentSpanId: "run",
      role,
      providerId,
      model,
      stage: "build",
      type: "agent.passed",
      status: "passed",
      durationMs: opts.durationMs ?? 1200,
      ...(opts.costUsd !== undefined ? { costUsd: opts.costUsd } : {}),
    }),
    makeTraceEvent(runId, 4, {
      pipelineId,
      specId,
      type: "run.passed",
      status: "passed",
      local: "passed",
    }),
  ];
  return makeTraceDetail(
    runId,
    events,
    { pipelineId, specId },
    opts.complete === false ? { complete: false, issues: ["missing_end"] } : {}
  );
}

describe("v0.9 Data Readiness Gate, Capability Profiler & Multi-Objective Dynamic Router", () => {
  it("Data Readiness Gate rejects small sample sets, synthetic/mock-only runs, and low-coverage runs, and passes when threshold is met", () => {
    // 1. Small sample set (< minSamplesPerBucket=10)
    const smallTraces = Array.from({ length: 6 }, (_, i) => makeRealTrace(`run-small-${i}`));
    const smallReport = evaluateDataReadiness(smallTraces);
    assert.equal(smallReport.ready, false);
    assert.equal(smallReport.totalRunsScanned, 6);
    assert.equal(smallReport.validRunsCount, 6);
    assert.equal(smallReport.eligibleBuckets.length, 0);
    assert.deepEqual(smallReport.insufficientBuckets, [
      {
        bucket: formatReadinessBucket("builder", "feature-build"),
        role: "builder",
        taskType: "feature-build",
        validCount: 6,
        requiredCount: 10,
      },
    ]);
    assert.throws(() => assertDataReadinessForActivation(smallReport), /Auto-activation blocked/);

    // 2. Synthetic / mock-only runs (even when count >= 10)
    const syntheticRecords = [
      ...Array.from({ length: 4 }, (_, i) =>
        makeRealTrace(`run-mock-${i}`, { providerId: "mock" })
      ),
      ...Array.from({ length: 4 }, (_, i) =>
        makeRealTrace(`run-synth-spec-${i}`, { specId: `synthetic-bench-${i}` })
      ),
      ...Array.from({ length: 4 }, (_, i) => ({
        runId: `run-synth-flag-${i}`,
        role: "builder",
        pipelineId: "feature-build",
        providerId: "codex",
        synthetic: true,
        coverage: { complete: true },
      })),
    ];
    const synthReport = evaluateDataReadiness(syntheticRecords);
    assert.equal(synthReport.ready, false);
    assert.equal(synthReport.totalRunsScanned, 12);
    assert.equal(synthReport.validRunsCount, 0);
    assert.equal(synthReport.filteredSyntheticCount, 12);
    assert.equal(synthReport.filteredIncompleteCount, 0);

    // 3. Low-coverage runs (coverage.complete === false or coverageRate < 0.8)
    const lowCoverageRecords = [
      ...Array.from({ length: 6 }, (_, i) =>
        makeRealTrace(`run-incomp-${i}`, { complete: false })
      ),
      ...Array.from({ length: 6 }, (_, i) => ({
        runId: `run-lowrate-${i}`,
        role: "builder",
        pipelineId: "feature-build",
        providerId: "codex",
        coverage: { complete: true },
        coverageRate: 0.65,
      })),
    ];
    const lowCovReport = evaluateDataReadiness(lowCoverageRecords);
    assert.equal(lowCovReport.ready, false);
    assert.equal(lowCovReport.validRunsCount, 0);
    assert.equal(lowCovReport.filteredIncompleteCount, 12);

    // 4. Passes once threshold is met while ignoring mixed synthetic/incomplete traces
    const mixedRecords = [
      ...Array.from({ length: 10 }, (_, i) =>
        makeRealTrace(`run-valid-builder-${i}`, { role: "builder", pipelineId: "feature-build" })
      ),
      ...Array.from({ length: 3 }, (_, i) =>
        makeRealTrace(`run-valid-reviewer-${i}`, { role: "reviewer", pipelineId: "feature-build" })
      ),
      ...syntheticRecords.slice(0, 3),
      ...lowCoverageRecords.slice(0, 2),
    ];
    const readyReport = evaluateDataReadiness(mixedRecords);
    assert.equal(readyReport.ready, true);
    assert.equal(readyReport.totalRunsScanned, 18);
    assert.equal(readyReport.validRunsCount, 13);
    assert.equal(readyReport.filteredSyntheticCount, 3);
    assert.equal(readyReport.filteredIncompleteCount, 2);
    assert.equal(readyReport.eligibleBuckets.length, 1);
    assert.equal(readyReport.eligibleBuckets[0]!.bucket, "builder::feature-build");
    assert.equal(readyReport.eligibleBuckets[0]!.validCount, 10);
    assert.equal(readyReport.eligibleBuckets[0]!.coverageRate, 1);
    assert.equal(readyReport.insufficientBuckets.length, 1);
    assert.equal(readyReport.insufficientBuckets[0]!.bucket, "reviewer::feature-build");
    assert.equal(isBucketReady(readyReport, "builder", "feature-build"), true);
    assert.equal(isBucketReady(readyReport, "reviewer", "feature-build"), false);
    assert.doesNotThrow(() => assertDataReadinessForActivation(readyReport));

    // 5. Enforces minTotalValidSamples even when minSamplesPerBucket is smaller
    const customReport = evaluateDataReadiness(
      Array.from({ length: 5 }, (_, i) => makeRealTrace(`run-min5-${i}`)),
      { minSamplesPerBucket: 5, minTotalValidSamples: 10 }
    );
    assert.equal(customReport.ready, false);
    assert.match(customReport.reason, /minTotalValidSamples=10/);
  });

  it("Capability Profiler computes exact P50/P95 latencies, repair rounds, failure modes, honest cost reporting, and atomic persistence", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-opt-profiler-"));
    try {
      const homeDir = path.join(tmp, "sf-home");

      // 5 samples for codex::gpt-6.3-astra (durations: 100, 200, 300, 400, 500 -> P50=300, P95=480)
      // 3 with reported costs (0.02, 0.04, 0.06 -> avgKnownCostUsd=0.04), 2 unreported
      const traceFailTimeout = makeTraceDetail("run-c-4", [
        makeTraceEvent("run-c-4", 1, { type: "run.created", status: "running" }),
        makeTraceEvent("run-c-4", 2, {
          kind: "agent",
          spanId: "agent:builder:1",
          parentSpanId: "run",
          role: "builder",
          providerId: "codex",
          model: "gpt-6.3-astra",
          stage: "build",
          type: "agent.failed",
          status: "failed",
          durationMs: 400,
          reason: "step_timeout exceeded",
        }),
        makeTraceEvent("run-c-4", 3, {
          type: "run.failed",
          status: "failed",
          reason: "step_timeout",
        }),
      ]);

      const traceFailCheck = makeTraceDetail("run-c-5", [
        makeTraceEvent("run-c-5", 1, { type: "run.created", status: "running" }),
        makeTraceEvent("run-c-5", 2, {
          kind: "agent",
          spanId: "agent:builder:1",
          parentSpanId: "run",
          role: "builder",
          providerId: "codex",
          model: "gpt-6.3-astra",
          stage: "build",
          type: "agent.passed",
          status: "passed",
          durationMs: 500,
        }),
        makeTraceEvent("run-c-5", 3, {
          kind: "check",
          spanId: "check:deterministic:unit",
          parentSpanId: "run",
          nodeId: "verify",
          type: "check.failed",
          status: "failed",
          reason: "deterministic test failed",
        }),
        makeTraceEvent("run-c-5", 4, {
          type: "run.failed",
          status: "failed",
          reason: "check_failed",
        }),
      ]);

      // Profile with zero reported costs for claude::claude-sonnet-5 -> avgKnownCostUsd MUST be null (never $0!)
      const snapshot = buildCapabilityProfiles(
        {
          roleLedgerEntries: [
            {
              runId: "run-c-1",
              roleId: "builder",
              pipelineId: "feature-build",
              providerId: "codex",
              model: "gpt-6.3-astra",
              success: true,
              repairRounds: 0,
              durationMs: 100,
              costUsd: 0.02,
            },
            {
              runId: "run-c-2",
              roleId: "builder",
              pipelineId: "feature-build",
              providerId: "codex",
              model: "gpt-6.3-astra",
              success: true,
              repairRounds: 1,
              durationMs: 200,
              costUsd: 0.04,
            },
            {
              runId: "run-c-3",
              roleId: "builder",
              pipelineId: "feature-build",
              providerId: "codex",
              model: "gpt-6.3-astra",
              success: true,
              repairRounds: 0,
              durationMs: 300,
              costUsd: 0.06,
            },
            {
              runId: "run-c-4",
              roleId: "builder",
              pipelineId: "feature-build",
              providerId: "codex",
              model: "gpt-6.3-astra",
              success: false,
              repairRounds: 2,
              durationMs: 400,
            },
            {
              runId: "run-c-5",
              roleId: "builder",
              pipelineId: "feature-build",
              providerId: "codex",
              model: "gpt-6.3-astra",
              success: false,
              repairRounds: 1,
              durationMs: 500,
            },
            // Unreported cost provider
            {
              runId: "run-cl-1",
              roleId: "builder",
              pipelineId: "feature-build",
              providerId: "claude",
              model: "claude-sonnet-5",
              success: true,
              durationMs: 250,
            },
            {
              runId: "run-cl-2",
              roleId: "builder",
              pipelineId: "feature-build",
              providerId: "claude",
              model: "claude-sonnet-5",
              success: true,
              durationMs: 350,
            },
          ],
          traces: [traceFailTimeout, traceFailCheck],
        },
        { homeDir, now: "2026-06-01T12:00:00.000Z" }
      );

      assert.equal(snapshot.totalSamples, 7);
      assert.equal(snapshot.profiles.length, 2);

      const codex = snapshot.profiles.find(p => p.providerId === "codex")!;
      assert.ok(codex);
      assert.equal(codex.sampleCount, 5);
      assert.equal(codex.successCount, 3);
      assert.equal(codex.failureCount, 2);
      assert.equal(codex.successRate, 0.6);
      assert.equal(codex.firstPassCount, 2); // run-c-1 and run-c-3 (repairRounds=0 & success)
      assert.equal(codex.firstPassRate, 0.4);
      assert.equal(codex.avgRepairRounds, 0.8); // (0+1+0+2+1)/5 = 0.8
      assert.equal(codex.p50DurationMs, 300);
      assert.equal(codex.p95DurationMs, 480);
      assert.equal(codex.reportedCostCount, 3);
      assert.equal(codex.unreportedCostCount, 2);
      assert.equal(codex.avgKnownCostUsd, 0.04);
      assert.equal(codex.failureModes.timeout, 1);
      assert.equal(codex.failureModes.check_failed, 1);

      const claude = snapshot.profiles.find(p => p.providerId === "claude")!;
      assert.ok(claude);
      assert.equal(claude.sampleCount, 2);
      assert.equal(claude.reportedCostCount, 0);
      assert.equal(claude.unreportedCostCount, 2);
      assert.equal(claude.avgKnownCostUsd, null);
      assert.equal(claude.p50DurationMs, 300);

      // Verify atomic persistence & reload
      const expectedPath = resolveCapabilityProfilesPath(homeDir);
      assert.equal(fs.existsSync(expectedPath), true);
      const reloaded = loadCapabilityProfiles({ homeDir });
      assert.ok(reloaded);
      assert.deepEqual(reloaded, snapshot);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("Dynamic Router enforces shadow zero-side-effect, active multi-objective ranking, missing-cost neutrality, cold-start block, guardrails, and fallback chain", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-opt-router-"));
    try {
      const homeDir = path.join(tmp, "sf-home");
      const pool = new GlobalPoolRuntime({ homeDir, failureThreshold: 2 });
      const t0 = Date.parse("2026-06-01T00:00:00.000Z");

      const targetA = { provider: "alpha", model: "m-slow-pricey" };
      const targetB = { provider: "beta", model: "m-fast-cheap" };
      const targetC = { provider: "gamma", model: "m-unknown-cost" };
      const targetDenied = { provider: "delta", model: "m-blocked" };
      const staticFallback = { provider: "fallback-safe", model: "m-static" };

      const profiles = buildCapabilityProfiles([
        // alpha: lower success (0.7), slower (1000ms), expensive ($0.50)
        ...Array.from({ length: 10 }, (_, i) => ({
          runId: `a-${i}`,
          roleId: "builder",
          pipelineId: "feature-build",
          providerId: "alpha",
          model: "m-slow-pricey",
          success: i < 7,
          durationMs: 1000,
          costUsd: 0.5,
        })),
        // beta: high success (0.95 -> 19/20), fast (200ms), cheap ($0.05)
        ...Array.from({ length: 20 }, (_, i) => ({
          runId: `b-${i}`,
          roleId: "builder",
          pipelineId: "feature-build",
          providerId: "beta",
          model: "m-fast-cheap",
          success: i < 19,
          durationMs: 200,
          costUsd: 0.05,
        })),
        // gamma: same success & latency as beta, but cost is UNKNOWN (unreported)
        ...Array.from({ length: 20 }, (_, i) => ({
          runId: `g-${i}`,
          roleId: "builder",
          pipelineId: "feature-build",
          providerId: "gamma",
          model: "m-unknown-cost",
          success: i < 19,
          durationMs: 200,
        })),
      ]);

      const targets = [targetA, targetB, targetC, targetDenied];

      // 1. Disabled mode returns original targets untouched
      const disabled = rankTargetsDynamically({
        targets,
        profiles,
        mode: "disabled",
        role: "builder",
        taskType: "feature-build",
      });
      assert.deepEqual(disabled.effectiveTargets, targets);
      assert.equal(disabled.changed, false);

      // 2. Shadow mode: zero side effects on effectiveTargets, accurate recommendedTargets + shadowDiff
      const shadow = rankTargetsDynamically({
        targets: [targetA, targetB, targetC],
        profiles,
        mode: "shadow",
        role: "builder",
        taskType: "feature-build",
        fallbackTargets: [staticFallback],
      });
      assert.deepEqual(shadow.effectiveTargets, [targetA, targetB, targetC]);
      assert.equal(shadow.changed, false);
      assert.equal(shadow.shadowDiff.wouldChange, true);
      // beta ($0.05 known cheap) must rank ahead of gamma (unknown cost treated neutrally, NOT $0!) and alpha
      assert.deepEqual(
        shadow.recommendedTargets.map(t => t.provider),
        ["beta", "gamma", "alpha", "fallback-safe"]
      );
      const gammaScore = shadow.scores.find(s => s.provider === "gamma")!;
      assert.equal(gammaScore.costKnown, false);
      assert.equal(gammaScore.avgKnownCostUsd, null);
      assert.equal(gammaScore.components.cost, 0.5); // Neutral rather than 1.0 ($0)
      const betaScore = shadow.scores.find(s => s.provider === "beta")!;
      assert.equal(betaScore.components.cost, 1);

      // 3. Cold-start block in active mode when readinessReady === false
      const coldStartBlocked = rankTargetsDynamically({
        targets: [targetA, targetB],
        profiles,
        mode: "active",
        role: "builder",
        taskType: "feature-build",
        readinessReady: false,
      });
      assert.equal(coldStartBlocked.readinessBlocked, true);
      assert.equal(coldStartBlocked.fallbackReason, "cold_start_blocked");
      assert.deepEqual(coldStartBlocked.effectiveTargets, [targetA, targetB]);
      assert.equal(coldStartBlocked.changed, false);

      // 4. Active mode with denyList + open circuit exclusion + fallback chain preservation
      const betaKey = providerModelKey("beta", "m-fast-cheap");
      pool.recordFailure(betaKey, "429 rate limit", t0 + 100);
      pool.recordFailure(betaKey, "429 rate limit", t0 + 200); // circuit now open
      const snap = pool.getSnapshot(t0 + 500);

      const active = rankTargetsDynamically({
        targets,
        fallbackTargets: [staticFallback],
        profiles,
        poolSnapshot: snap,
        mode: "active",
        role: "builder",
        taskType: "feature-build",
        denyList: ["delta::m-blocked"],
        readinessReady: true,
        nowMs: t0 + 500,
      });
      assert.equal(active.readinessBlocked, false);
      assert.equal(active.changed, true);
      assert.deepEqual(
        active.effectiveTargets.map(t => t.provider),
        ["gamma", "alpha", "fallback-safe"]
      );
      assert.equal(active.excluded.some(e => e.key === "delta::m-blocked" && e.reason === "deny_list"), true);
      assert.equal(active.excluded.some(e => e.key === betaKey && e.reason === "circuit_open_cooldown"), true);

      // 5. Fallback chain preservation when ALL primary targets are excluded (e.g. open circuit)
      const alphaKey = providerModelKey("alpha", "m-slow-pricey");
      pool.recordFailure(alphaKey, "down", t0 + 100);
      pool.recordFailure(alphaKey, "down", t0 + 200);
      const allOpenSnap = pool.getSnapshot(t0 + 500);

      const fallbackOnly = rankTargetsDynamically({
        targets: [targetA, targetB],
        fallbackTargets: [staticFallback],
        profiles,
        poolSnapshot: allOpenSnap,
        mode: "active",
        role: "builder",
        taskType: "feature-build",
        readinessReady: true,
        nowMs: t0 + 500,
      });
      assert.deepEqual(fallbackOnly.effectiveTargets, [staticFallback]);

      // Even with no explicit fallbackTargets, all-open circuits never degrade to 0 targets
      const neverZero = rankTargetsDynamically({
        targets: [targetA, targetB],
        profiles,
        poolSnapshot: allOpenSnap,
        mode: "active",
        role: "builder",
        taskType: "feature-build",
        readinessReady: true,
        nowMs: t0 + 500,
      });
      assert.equal(neverZero.effectiveTargets.length, 2);
      assert.equal(neverZero.fallbackReason, "guardrail_fallback_chain_preserved");

      // 6. allowList restricts targets deterministically
      const allowOnly = rankTargetsDynamically({
        targets: [targetA, targetB, targetC],
        profiles,
        mode: "active",
        role: "builder",
        taskType: "feature-build",
        allowList: ["alpha::m-slow-pricey"],
        readinessReady: true,
      });
      assert.deepEqual(allowOnly.effectiveTargets, [targetA]);
      assert.equal(allowOnly.excluded.length, 2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
