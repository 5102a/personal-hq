import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { execSilent } from "../src/exec/silent-exec.js";
import { writeJsonAtomic } from "../src/engine/gate.js";
import { digest } from "../src/state/actions.js";
import {
  analyzeCriticalPath,
  compareRuns,
  diagnoseTrace,
  summarizeCostAndCoverage,
} from "../src/trace/analytics.js";
import type { TraceDetail } from "../src/trace/api.js";
import { PersistentTraceIndex } from "../src/trace/index-store.js";
import type { TraceEvent, TraceStatus } from "../src/trace/model.js";
import { projectTrace } from "../src/trace/project.js";
import { cleanupSandboxReplay, prepareSandboxReplay } from "../src/trace/sandbox.js";
import { recordTrace } from "../src/trace/store.js";

function makeEvent(
  runId: string,
  seq: number,
  overrides: Partial<TraceEvent> = {},
): TraceEvent {
  const ts = new Date(Date.parse("2026-01-01T00:00:00.000Z") + seq * 1000).toISOString();
  return {
    factoryId: "demo",
    projectId: "proj-a",
    requirementId: "req-1",
    specId: "spec-1",
    runId,
    traceId: "trace:" + runId,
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

function makeDetail(
  runId: string,
  events: TraceEvent[],
  summaryOverrides: Partial<TraceDetail["summary"]> = {},
  coverageOverrides: Partial<TraceDetail["coverage"]> = {},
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
      factoryId: "demo",
      projectId: "proj-a",
      requirementId: "req-1",
      specId: "spec-1",
      runId,
      traceId: "trace:" + runId,
      startedAt: events[0]?.occurredAt ?? "2026-01-01T00:00:00.000Z",
      updatedAt: projection.ts ?? "2026-01-01T00:00:10.000Z",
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

test("compareRuns detects model route delta, first divergence, check diffs, and honest cost delta", () => {
  const eventsA: TraceEvent[] = [
    makeEvent("run-a", 1, { type: "run.created", status: "running" }),
    makeEvent("run-a", 2, {
      kind: "stage", spanId: "stage:build", parentSpanId: "run",
      stage: "build", nodeId: "build", type: "stage.started", status: "running",
    }),
    makeEvent("run-a", 3, {
      kind: "agent", spanId: "agent:build:1", parentSpanId: "stage:build",
      stage: "build", nodeId: "build", role: "builder",
      providerId: "codex", model: "gpt-6.2-old", type: "agent.started", status: "running",
    }),
    makeEvent("run-a", 4, {
      kind: "agent", spanId: "agent:build:1", parentSpanId: "stage:build",
      stage: "build", nodeId: "build", role: "builder",
      providerId: "codex", model: "gpt-6.2-old", type: "agent.failed",
      status: "failed", reason: "provider_error", durationMs: 1200,
    }),
    makeEvent("run-a", 5, {
      kind: "check", spanId: "check:deterministic:1:0", parentSpanId: "run",
      stage: "verify", nodeId: "lint", type: "check.failed",
      status: "failed", reason: "lint_error", durationMs: 400,
    }),
    makeEvent("run-a", 6, {
      kind: "check", spanId: "check:deterministic:1:1", parentSpanId: "run",
      stage: "verify", nodeId: "types", type: "check.passed",
      status: "passed", durationMs: 300,
    }),
    makeEvent("run-a", 7, {
      kind: "run", spanId: "run", type: "run.failed",
      status: "failed", local: "failed", durationMs: 2000, waitingMs: 500,
    }),
  ];

  const eventsB: TraceEvent[] = [
    makeEvent("run-b", 1, { type: "run.created", status: "running" }),
    makeEvent("run-b", 2, {
      kind: "stage", spanId: "stage:build", parentSpanId: "run",
      stage: "build", nodeId: "build", type: "stage.started", status: "running",
    }),
    makeEvent("run-b", 3, {
      kind: "agent", spanId: "agent:build:1", parentSpanId: "stage:build",
      stage: "build", nodeId: "build", role: "builder",
      providerId: "codex", model: "gpt-6.3-astra", type: "agent.started", status: "running",
    }),
    makeEvent("run-b", 4, {
      kind: "agent", spanId: "agent:build:1", parentSpanId: "stage:build",
      stage: "build", nodeId: "build", role: "builder",
      providerId: "codex", model: "gpt-6.3-astra", type: "agent.passed",
      status: "passed", durationMs: 800, costUsd: 0.12,
    }),
    makeEvent("run-b", 5, {
      kind: "check", spanId: "check:deterministic:1:0", parentSpanId: "run",
      stage: "verify", nodeId: "lint", type: "check.passed",
      status: "passed", durationMs: 350,
    }),
    makeEvent("run-b", 6, {
      kind: "check", spanId: "check:deterministic:1:1", parentSpanId: "run",
      stage: "verify", nodeId: "types", type: "check.failed",
      status: "failed", reason: "type_mismatch", durationMs: 250,
    }),
    makeEvent("run-b", 7, {
      kind: "run", spanId: "run", type: "run.passed",
      status: "passed", local: "passed", durationMs: 1500, waitingMs: 200,
    }),
  ];

  const traceA = makeDetail("run-a", eventsA);
  const traceB = makeDetail("run-b", eventsB);
  const diff = compareRuns(traceA, traceB);

  assert.equal(diff.statusTransition.from, "failed");
  assert.equal(diff.statusTransition.to, "passed");
  assert.equal(diff.statusTransition.changed, true);

  // First divergence is agent:build:1 at seq 3 where model changed, NOT root "run"
  assert.equal(diff.firstDivergenceSpanId, "agent:build:1");
  assert.equal(diff.routeDeltas.length, 1);
  assert.equal(diff.routeDeltas[0]?.modelFrom, "gpt-6.2-old");
  assert.equal(diff.routeDeltas[0]?.modelTo, "gpt-6.3-astra");

  // Check diffs: one fixed, one regressed
  const lintDiff = diff.checkDiffs.find(c => c.nodeId === "lint");
  const typesDiff = diff.checkDiffs.find(c => c.nodeId === "types");
  assert.equal(lintDiff?.outcome, "fixed");
  assert.equal(typesDiff?.outcome, "regressed");

  // Timing deltas
  assert.equal(diff.durationMsA, 2500);
  assert.equal(diff.durationMsB, 1700);
  assert.equal(diff.durationDeltaMs, -800);
  assert.equal(diff.waitingMsA, 500);
  assert.equal(diff.waitingMsB, 200);
  assert.equal(diff.waitingDeltaMs, -300);

  // Honest cost: A has no reported cost -> knownCostUsdA is null -> knownCostDeltaUsd must be null
  assert.equal(diff.knownCostUsdA, null);
  assert.equal(diff.knownCostUsdB, 0.12);
  assert.equal(diff.knownCostDeltaUsd, null);

  // When both report cost, delta is computed
  const traceAWithCost = makeDetail("run-a2", [
    ...eventsA.slice(0, 3),
    { ...eventsA[3]!, costUsd: 0.2 },
    ...eventsA.slice(4),
  ]);
  const diffWithBothCosts = compareRuns(traceAWithCost, traceB);
  assert.ok(Math.abs((diffWithBothCosts.knownCostDeltaUsd ?? 0) - (-0.08)) < 1e-9);
});

test("analyzeCriticalPath splits execution vs waiting and ranks bottleneck spans/nodes/stages", () => {
  const run1Events: TraceEvent[] = [
    makeEvent("r1", 1, { type: "run.created", status: "running" }),
    makeEvent("r1", 2, {
      kind: "stage", spanId: "stage:plan", parentSpanId: "run",
      stage: "plan", nodeId: "planner", type: "stage.passed", status: "passed", durationMs: 300,
    }),
    makeEvent("r1", 3, {
      kind: "agent", spanId: "agent:plan", parentSpanId: "stage:plan",
      stage: "plan", nodeId: "planner", role: "planner", type: "agent.passed",
      status: "passed", durationMs: 300,
    }),
    makeEvent("r1", 4, {
      kind: "stage", spanId: "stage:build", parentSpanId: "run",
      stage: "build", nodeId: "builder", type: "stage.passed", status: "passed",
      links: ["stage:plan"], durationMs: 2500,
    }),
    makeEvent("r1", 5, {
      kind: "agent", spanId: "agent:build", parentSpanId: "stage:build",
      stage: "build", nodeId: "builder", role: "builder", type: "agent.passed",
      status: "passed", durationMs: 2500,
    }),
    makeEvent("r1", 6, {
      kind: "wait", spanId: "wait:approval", parentSpanId: "run",
      stage: "gate", nodeId: "approval-gate", type: "wait.passed",
      status: "passed", links: ["stage:build"], waitingMs: 4000,
    }),
    makeEvent("r1", 7, {
      kind: "gate", spanId: "gate:r1", parentSpanId: "run",
      stage: "gate", nodeId: "gate", type: "gate.passed",
      status: "passed", links: ["wait:approval"], durationMs: 200, waitingMs: 100,
    }),
    makeEvent("r1", 8, {
      kind: "run", spanId: "run", type: "run.passed",
      status: "passed", durationMs: 3000, waitingMs: 4100,
    }),
  ];

  const run2Events: TraceEvent[] = [
    makeEvent("r2", 1, { type: "run.created", status: "running" }),
    makeEvent("r2", 2, {
      kind: "agent", spanId: "agent:build2", parentSpanId: "run",
      stage: "build", nodeId: "builder", role: "builder", type: "agent.passed",
      status: "passed", durationMs: 1500,
    }),
    makeEvent("r2", 3, {
      kind: "run", spanId: "run", type: "run.passed",
      status: "passed", durationMs: 1500, waitingMs: 0,
    }),
  ];

  const single = analyzeCriticalPath(makeDetail("r1", run1Events), { topN: 3 });
  assert.equal(single.activeExecutionMs, 3000);
  assert.equal(single.waitingMs, 4100);
  assert.equal(single.totalDurationMs, 7100);
  assert.equal(single.criticalPath.spans[0]?.spanId, "wait:approval");
  assert.equal(single.criticalPath.totalMs, 7100);
  assert.equal(single.bottleneckSpans[0]?.spanId, "wait:approval");
  assert.equal(single.bottleneckSpans[1]?.spanId, "agent:build");

  const multi = analyzeCriticalPath([makeDetail("r1", run1Events), makeDetail("r2", run2Events)], { topN: 2 });
  assert.equal(multi.runCount, 2);
  assert.equal(multi.activeExecutionMs, 4500);
  assert.equal(multi.waitingMs, 4100);
  // Across both runs: approval-gate has 4000ms wait, builder has 2500 + 1500 = 4000ms active
  assert.equal(multi.slowestStages[0]?.stage, "gate");
  assert.equal(multi.slowestStages[1]?.stage, "build");
  assert.equal(multi.slowestNodes.length, 2);
});

test("diagnoseTrace finds first failure, traces fallback chain, blast radius, and classifies modes", () => {
  const failedEvents: TraceEvent[] = [
    makeEvent("diag-1", 1, { type: "run.created", status: "running" }),
    makeEvent("diag-1", 2, {
      kind: "stage", spanId: "stage:build", parentSpanId: "run",
      stage: "build", nodeId: "build-node", type: "stage.started", status: "running",
    }),
    makeEvent("diag-1", 3, {
      kind: "agent", spanId: "agent:build:1", parentSpanId: "stage:build",
      stage: "build", nodeId: "build-node", role: "builder", attempt: 1,
      providerId: "primary-cli", model: "model-a", type: "agent.failed",
      status: "failed", reason: "provider_timeout",
    }),
    makeEvent("diag-1", 4, {
      kind: "decision", spanId: "decision:retry", parentSpanId: "stage:build",
      type: "dispatch.retry", status: "confirmed", links: ["agent:build:1"],
    }),
    makeEvent("diag-1", 5, {
      kind: "agent", spanId: "agent:build:2", parentSpanId: "stage:build",
      stage: "build", nodeId: "build-node", role: "builder", attempt: 2,
      providerId: "fallback-cli", model: "model-b",
      previousSpanId: "agent:build:1", links: ["decision:retry"],
      type: "agent.failed", status: "failed", reason: "provider_error",
    }),
    makeEvent("diag-1", 6, {
      kind: "stage", spanId: "stage:verify", parentSpanId: "run",
      stage: "verify", nodeId: "verify-node", links: ["stage:build"],
      type: "stage.blocked", status: "blocked", reason: "upstream_failed",
    }),
    makeEvent("diag-1", 7, {
      kind: "gate", spanId: "gate:r1", parentSpanId: "run",
      stage: "gate", nodeId: "release-gate", links: ["agent:build:2", "stage:verify"],
      type: "gate.blocked", status: "blocked", reason: "verification_blocked",
    }),
    makeEvent("diag-1", 8, {
      kind: "stage", spanId: "stage:build", parentSpanId: "run",
      stage: "build", nodeId: "build-node", type: "stage.failed", status: "failed",
    }),
    makeEvent("diag-1", 9, {
      kind: "run", spanId: "run", type: "run.failed", status: "failed", reason: "provider_timeout",
    }),
  ];

  const diag = diagnoseTrace(makeDetail("diag-1", failedEvents));
  assert.equal(diag.healthy, false);
  assert.equal(diag.firstFailureSpan?.spanId, "agent:build:1");
  assert.equal(diag.failureMode, "timeout");
  assert.equal(diag.fallbackAttempted, true);
  assert.deepEqual(diag.retryChain.map(s => s.spanId), ["agent:build:1", "decision:retry", "agent:build:2"]);
  assert.ok(diag.affectedSpans.includes("stage:verify"));
  assert.ok(diag.affectedSpans.includes("gate:r1"));
  assert.ok(diag.affectedNodeIds.includes("verify-node"));
  assert.ok(diag.affectedNodeIds.includes("release-gate"));
  assert.ok(diag.remediationHints.length > 0);

  // Verify remaining failure mode classifications
  const modeCases: Array<{ span: Partial<TraceEvent>; cov?: Partial<TraceDetail["coverage"]>; expected: string }> = [
    {
      span: { kind: "check", spanId: "check:scope:1:0", type: "check.failed", status: "failed", reason: "scope_violation" },
      expected: "scope_violation",
    },
    {
      span: { kind: "check", spanId: "check:deterministic:1:0", type: "check.failed", status: "failed", reason: "exit_1" },
      expected: "check_failed",
    },
    {
      span: { kind: "approval", spanId: "approval:1", type: "approval.stale", status: "stale", reason: "approval_expired" },
      expected: "approval_expired",
    },
    {
      span: { kind: "check", spanId: "dep:1", type: "dependency.checked", status: "blocked", reason: "work_order" },
      expected: "dependency_blocked",
    },
    {
      span: { kind: "check", spanId: "res:1", type: "resource.reserved", status: "blocked", reason: "resource_expired" },
      expected: "resource_unavailable",
    },
    {
      span: { kind: "agent", spanId: "agent:x", type: "agent.failed", status: "failed", reason: "http_500" },
      expected: "provider_error",
    },
    {
      span: { kind: "run", spanId: "run", type: "run.created", status: "running" },
      cov: { liveness: "unconfirmed" },
      expected: "crash_unconfirmed",
    },
    {
      span: { kind: "observation", spanId: "obs:1", type: "observation.failed", status: "failed" },
      expected: "unknown",
    },
  ];

  for (let i = 0; i < modeCases.length; i++) {
    const mc = modeCases[i]!;
    const evs = [makeEvent(`m-${i}`, 1, mc.span)];
    const d = diagnoseTrace(makeDetail(`m-${i}`, evs, {}, mc.cov));
    assert.equal(d.failureMode, mc.expected, `case ${i} expected ${mc.expected} got ${d.failureMode}`);
  }

  // Healthy passed run
  const healthy = diagnoseTrace(makeDetail("ok", [
    makeEvent("ok", 1, { type: "run.created", status: "running" }),
    makeEvent("ok", 2, { type: "run.passed", status: "passed", local: "passed" }),
  ]));
  assert.equal(healthy.healthy, true);
  assert.equal(healthy.firstFailureSpan, null);
  assert.equal(healthy.failureMode, null);
});

test("summarizeCostAndCoverage enforces honest accounting and computes tool coverage", () => {
  const reportedTrace = makeDetail("c-1", [
    makeEvent("c-1", 1, { type: "run.created", status: "running" }),
    makeEvent("c-1", 2, {
      kind: "agent", spanId: "agent:b:1", parentSpanId: "run",
      nodeId: "build", role: "builder", providerId: "codex", model: "gpt-6.3-astra",
      type: "agent.passed", status: "passed",
    }),
    makeEvent("c-1", 3, {
      kind: "tool", spanId: "tool:1", parentSpanId: "agent:b:1",
      nodeId: "build", role: "builder", providerId: "codex", model: "gpt-6.3-astra",
      tool: "local-cli", type: "tool.completed", status: "passed",
      tokensIn: 1200, tokensOut: 450, costUsd: 0.08,
    }),
    makeEvent("c-1", 4, {
      kind: "run", spanId: "run", type: "run.passed", status: "passed",
    }),
  ], { requirementId: "req-alpha" });

  // Second run reports NO cost and NO tokens (opaque adapter dispatch with no tool spans)
  const unreportedTrace = makeDetail("c-2", [
    makeEvent("c-2", 1, { type: "run.created", status: "running" }),
    makeEvent("c-2", 2, {
      kind: "agent", spanId: "agent:rev:1", parentSpanId: "run",
      nodeId: "review", role: "reviewer", providerId: "legacy-cli", model: "opaque-1",
      type: "agent.passed", status: "passed",
    }),
    makeEvent("c-2", 3, {
      kind: "run", spanId: "run", type: "run.passed", status: "passed",
    }),
  ], { requirementId: "req-alpha" });

  // Third run reports explicit $0 cost (free/local) -> counts as reported!
  const zeroCostTrace = makeDetail("c-3", [
    makeEvent("c-3", 1, { type: "run.created", status: "running" }),
    makeEvent("c-3", 2, {
      kind: "agent", spanId: "agent:plan:1", parentSpanId: "run",
      nodeId: "plan", role: "planner", providerId: "local-mock", model: "mock",
      type: "agent.passed", status: "passed", costUsd: 0, tokensIn: 100, tokensOut: 50,
    }),
    makeEvent("c-3", 3, {
      kind: "run", spanId: "run", type: "run.passed", status: "passed",
    }),
  ], { requirementId: "req-beta" });

  const summary = summarizeCostAndCoverage([reportedTrace, unreportedTrace, zeroCostTrace]);

  assert.equal(summary.totalRuns, 3);
  assert.equal(summary.reportedRuns, 2);
  assert.equal(summary.unreportedRuns, 1);
  assert.equal(summary.complete, false);
  assert.ok(Math.abs(summary.totalKnownCostUsd - 0.08) < 1e-9);
  assert.equal(summary.tokensReportedRuns, 2);
  assert.equal(summary.tokensUnreportedRuns, 1);
  assert.equal(summary.totalKnownTokensIn, 1300);
  assert.equal(summary.totalKnownTokensOut, 500);

  assert.equal(summary.byRequirement["req-alpha"]?.reportedRuns, 1);
  assert.equal(summary.byRequirement["req-alpha"]?.unreportedRuns, 1);
  assert.equal(summary.byRequirement["req-alpha"]?.costComplete, false);
  assert.equal(summary.byRequirement["req-beta"]?.reportedRuns, 1);
  assert.equal(summary.byRequirement["req-beta"]?.costComplete, true);

  assert.ok(Math.abs((summary.byRole["builder"]?.totalKnownCostUsd ?? 0) - 0.08) < 1e-9);
  assert.equal(summary.byRole["builder"]?.costComplete, true);
  assert.equal(summary.byRole["reviewer"]?.unreportedCostSpans, 1);
  assert.equal(summary.byRole["reviewer"]?.costComplete, false);
  assert.equal(summary.byProviderModel["codex/gpt-6.3-astra"]?.totalKnownTokensIn, 1200);
  assert.equal(summary.byNode["build"]?.totalKnownTokensOut, 450);

  // Tool coverage: 1 covered agent (c-1) vs 2 opaque agents (c-2, c-3)
  assert.equal(summary.toolCoverage.toolSpanCount, 1);
  assert.equal(summary.toolCoverage.coveredDispatchCount, 1);
  assert.equal(summary.toolCoverage.opaqueDispatchCount, 2);
  assert.ok(Math.abs(summary.toolCoverage.coverageRatio - (1 / 3)) < 1e-9);
  assert.equal(summary.toolCoverage.byAdapter["codex"]?.coverageRatio, 1);
  assert.equal(summary.toolCoverage.byAdapter["legacy-cli"]?.coverageRatio, 0);
});

test("PersistentTraceIndex persists cache hits and invalidates entries when traceStamp changes", t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-trace-idx-"));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const runsDir = path.join(rootDir, "runs");
  const configPath = path.join(rootDir, "factory.yaml");
  fs.mkdirSync(runsDir, { recursive: true });

  const seedRun = (runId: string, opts: { projectId: string; requirementId: string; startedAt: string; status: "passed" | "failed" }) => {
    const dir = path.join(runsDir, runId);
    fs.mkdirSync(dir, { recursive: true });
    const state = {
      apiVersion: "software-factory/v1",
      kind: "RunState",
      runId,
      factoryId: "demo",
      projectId: opts.projectId,
      requirementId: opts.requirementId,
      specId: "spec-1",
      specPath: path.join(rootDir, "spec.yaml"),
      configPath,
      status: opts.status,
      currentStage: "gate",
      approved: true,
      startedAt: opts.startedAt,
      updatedAt: opts.startedAt,
      targetRepo: rootDir,
      baseBranch: "main",
      worktreeBranch: "sf/" + runId,
      worktreePath: dir,
      plan: null,
      repairRound: 0,
      consecutiveSameCauseFailures: 0,
      lastFailureFingerprint: null,
      builderRouteIndex: 0,
      providersUsed: [],
      lastChecks: [],
      lastReview: null,
      commitSha: null,
      warnings: [],
      error: null,
    };
    writeJsonAtomic(path.join(dir, "state.json"), state);
    const receipt = {
      apiVersion: "software-factory/v1",
      kind: "RunReceipt",
      runId,
      factoryId: "demo",
      projectId: opts.projectId,
      requirementId: opts.requirementId,
      specId: "spec-1",
      status: opts.status,
      riskLevel: "green",
      startedAt: opts.startedAt,
      finishedAt: opts.startedAt,
      durationMs: 100,
      workspace: {
        targetRepo: rootDir,
        baseBranch: "main",
        worktreeBranch: "sf/" + runId,
        worktreePath: dir,
        commitSha: null,
        changedFiles: [],
        scopeViolations: [],
      },
      checks: [],
      review: null,
      repairRounds: 0,
      providersUsed: [],
      warnings: [],
      nextAction: "done",
    };
    writeJsonAtomic(path.join(dir, "receipt.json"), receipt);
    recordTrace(dir, { kind: "run", type: "run.created", spanId: "run", status: "running" });
    recordTrace(dir, {
      kind: "agent", spanId: "agent:b:1", parentSpanId: "run",
      providerId: "codex", model: "gpt-6.3-astra", type: "agent.started", status: "running",
    });
    recordTrace(dir, {
      kind: "run", type: "run." + opts.status, spanId: "run", status: opts.status,
      local: opts.status,
      reason: opts.status === "failed" ? "provider_timeout" : undefined,
      evidenceRefs: ["receipt:" + digest(receipt)],
    });
    return { dir, receipt };
  };

  const r1 = seedRun("run-001", {
    projectId: "proj-alpha", requirementId: "req-100",
    startedAt: "2026-02-01T10:00:00.000Z", status: "passed",
  });
  seedRun("run-002", {
    projectId: "proj-beta", requirementId: "req-200",
    startedAt: "2026-02-02T10:00:00.000Z", status: "failed",
  });

  const index = new PersistentTraceIndex(runsDir);
  const first = index.queryWithStats(runsDir, {});
  assert.equal(first.entries.length, 2);
  assert.equal(first.stats.misses, 2);
  assert.equal(first.stats.hits, 0);
  assert.equal(first.stats.diskWrites, 1);
  assert.ok(fs.existsSync(path.join(runsDir, ".trace-index.json")));

  // Fresh index instance reading persisted .trace-index.json gets 100% cache hits without re-parsing
  const coldReader = new PersistentTraceIndex(runsDir);
  const second = coldReader.queryWithStats(runsDir, {});
  assert.equal(second.entries.length, 2);
  assert.equal(second.stats.hits, 2);
  assert.equal(second.stats.misses, 0);
  assert.equal(second.stats.diskWrites, 0);

  // Filter queries work on cached index
  assert.deepEqual(coldReader.query(runsDir, { projectId: "proj-alpha" }).map(e => e.runId), ["run-001"]);
  assert.deepEqual(coldReader.query(runsDir, { requirementId: "req-200" }).map(e => e.runId), ["run-002"]);
  assert.deepEqual(coldReader.query(runsDir, { status: "timeout" }).map(e => e.runId), ["run-002"]);
  assert.deepEqual(coldReader.query(runsDir, { q: "gpt-6.3-astra", limit: 1, offset: 1 }).map(e => e.runId), ["run-001"]);
  assert.deepEqual(
    coldReader.query(runsDir, { from: "2026-02-02T00:00:00.000Z", to: "2026-02-03T00:00:00.000Z" }).map(e => e.runId),
    ["run-002"],
  );

  // Mutating run-001 changes its traceStamp -> invalidates only run-001 while run-002 stays a cache hit!
  recordTrace(r1.dir, {
    kind: "observation", spanId: "obs:deploy", parentSpanId: "run",
    type: "observation.confirmed", status: "confirmed", live: "confirmed",
  });
  const afterMutation = coldReader.queryWithStats(runsDir, {});
  assert.equal(afterMutation.stats.misses, 1);
  assert.equal(afterMutation.stats.hits, 1);
  assert.equal(afterMutation.entries.find(e => e.runId === "run-001")?.summary.live, "confirmed");

  // Manual invalidate & rebuild
  assert.equal(coldReader.invalidate("run-001"), true);
  const afterInvalidate = coldReader.queryWithStats(runsDir, {});
  assert.equal(afterInvalidate.stats.misses, 1);
  assert.equal(afterInvalidate.stats.hits, 1);

  const rebuilt = coldReader.rebuild(runsDir);
  assert.equal(rebuilt.length, 2);
  assert.equal(coldReader.getLastStats().misses, 2);
});

test("prepareSandboxReplay enforces explicit authorization gate and creates isolated verify-only copy", async (t: TestContext) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-sandbox-test-"));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const repoDir = path.join(rootDir, "repo");
  const runDir = path.join(rootDir, "runs", "run-sbx");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });

  const git = async (args: string[], cwd = repoDir) => {
    const res = await execSilent({ command: "git", args, cwd, mode: "node-hidden" });
    assert.equal(res.exitCode, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout.trim();
  };

  await git(["init"]);
  await git(["config", "user.email", "test@example.com"]);
  await git(["config", "user.name", "Test User"]);

  fs.writeFileSync(path.join(repoDir, "app.txt"), "v1\n", "utf8");
  await git(["add", "app.txt"]);
  await git(["commit", "-m", "v1"]);
  const baseSha = await git(["rev-parse", "HEAD"]);

  // Advance repo past baseSha to verify sandbox checks out baseSha specifically
  fs.writeFileSync(path.join(repoDir, "app.txt"), "v2\n", "utf8");
  await git(["add", "app.txt"]);
  await git(["commit", "-m", "v2"]);

  writeJsonAtomic(path.join(runDir, "state.json"), {
    apiVersion: "software-factory/v1",
    kind: "RunState",
    runId: "run-sbx",
    specId: "spec-sbx",
    specPath: path.join(rootDir, "spec.yaml"),
    configPath: path.join(rootDir, "factory.yaml"),
    status: "failed_error",
    currentStage: "verify",
    approved: false,
    startedAt: "2026-02-01T00:00:00.000Z",
    updatedAt: "2026-02-01T00:01:00.000Z",
    targetRepo: repoDir,
    baseBranch: "HEAD",
    baseSha,
    worktreeBranch: "sf/run-sbx",
    worktreePath: path.join(rootDir, "wt"),
    plan: null,
    repairRound: 0,
    consecutiveSameCauseFailures: 0,
    lastFailureFingerprint: null,
    builderRouteIndex: 0,
    providersUsed: [],
    lastChecks: [],
    lastReview: null,
    commitSha: null,
    warnings: [],
    error: null,
  });

  // Safety gate: reject unauthorized calls
  await assert.rejects(
    prepareSandboxReplay({ runDir, authorized: false }),
    /unauthorized|authorized/i,
  );
  await assert.rejects(
    prepareSandboxReplay(runDir, { authorized: false }),
    /unauthorized|authorized/i,
  );

  // Authorized call creates isolated verify-only worktree at exact baseSha
  const handle = await prepareSandboxReplay({
    runDir,
    authorized: true,
    tempRootDir: path.join(rootDir, "sandboxes"),
  });
  t.after(() => cleanupSandboxReplay(handle));

  assert.equal(handle.sandbox, true);
  assert.equal(handle.authorized, true);
  assert.equal(handle.runId, "run-sbx");
  assert.equal(handle.baseSha, baseSha);
  assert.equal(handle.commitMode, "verify-only");
  assert.equal(handle.externalSideEffectsBlocked, true);
  assert.ok(fs.existsSync(handle.sandboxDir));
  assert.equal(
    fs.readFileSync(path.join(handle.sandboxDir, "app.txt"), "utf8").replace(/\r\n/g, "\n"),
    "v1\n",
  );
  assert.equal(await git(["rev-parse", "HEAD"], handle.sandboxDir), baseSha);

  await handle.cleanup();
  assert.equal(fs.existsSync(handle.sandboxDir), false);
});

test("failed verifier tools, budget exhaustion, and approval waits have distinct causes", () => {
  const first = makeEvent("repair", 1, {
    spanId: "tool:check:deterministic:1:4", kind: "tool", source: "verifier",
    type: "tool.failed", status: "failed", reason: "nonzero_exit",
  });
  assert.equal(diagnoseTrace(makeDetail("repair", [first])).failureMode, "check_failed");
  const repaired = diagnoseTrace(makeDetail("repair", [first,
    makeEvent("repair", 2, { spanId: "check:deterministic:2:4", kind: "check", type: "check.passed", status: "passed" }),
    makeEvent("repair", 3, { type: "run.failed", status: "failed", reason: "budget_exceeded" }),
  ]));
  assert.equal(repaired.firstFailureSpan?.spanId, first.spanId);
  assert.equal(repaired.failureMode, "timeout");
  const waiting = diagnoseTrace(makeDetail("approval", [
    makeEvent("approval", 1, { spanId: "approval:one", kind: "approval", type: "approval.requested", status: "waiting" }),
    makeEvent("approval", 2, { type: "run.waiting", status: "waiting", reason: "yellow_gate_approval" }),
  ]));
  assert.equal(waiting.firstFailureSpan, null);
  assert.match(waiting.remediationHints.join(" "), /approval/i);
});

test("a local pass does not hide host delivery failures or incomplete telemetry", () => {
  const done = makeEvent("post", 1, { type: "run.passed", status: "passed", local: "passed" });
  const failed = makeEvent("post", 2, {
    source: "host", kind: "tool", spanId: "tool:push:1", tool: "delivery.push", type: "tool.failed", status: "failed",
  });
  const diagnostic = diagnoseTrace(makeDetail("post", [done, failed]));
  assert.equal(diagnostic.healthy, false);
  assert.equal(diagnostic.firstFailureSpan?.spanId, failed.spanId);
  assert.notEqual(diagnostic.failureMode, "provider_error");
  assert.equal(diagnoseTrace(makeDetail("post", [done], {}, { complete: false, pending: 1 })).healthy, false);
});

test("partial usage is retained but cannot make a run fully accounted", () => {
  const partial = summarizeCostAndCoverage([makeDetail("usage", [
    makeEvent("usage", 1, { kind: "agent", type: "agent.passed", spanId: "a", status: "passed" }),
    makeEvent("usage", 2, { kind: "tool", type: "tool.completed", spanId: "t", parentSpanId: "a",
      status: "passed", tokensIn: 7, costUsd: 0.12 }),
    makeEvent("usage", 3, { kind: "agent", type: "agent.passed", spanId: "b", status: "passed" }),
  ])]);
  assert.equal(partial.totalKnownTokensIn, 7);
  assert.equal(partial.totalKnownCostUsd, 0.12);
  assert.equal(partial.complete, false);
  assert.equal(partial.tokensComplete, false);
  assert.equal(partial.byRequirement["req-1"]?.costComplete, false);
});

test("a successful host retry preserves failed attempts and cannot certify production", () => {
  const row = (seq: number, status: "failed" | "passed") => makeEvent("deploy", seq, {
    source: "host", kind: "tool", spanId: "host:" + seq, tool: "delivery.scm", type: "tool." + status, status,
  });
  const run = makeEvent("deploy", 1, { type: "run.passed", status: "passed", local: "passed" });
  const events = [run, row(2, "failed"), row(3, "failed"), row(4, "passed")];
  const detail = makeDetail("deploy", events);
  assert.deepEqual(detail.projection.deliveryActivity, [
    { tool: "delivery.scm", status: "passed", attempts: 3, failures: 2, seq: 4 },
  ]);
  assert.equal(detail.summary.delivery, "unknown");
  assert.equal(detail.summary.live, "unknown");
  assert.equal(diagnoseTrace(detail).failureMode, "delivery_unconfirmed");
  assert.equal(projectTrace(events, 2).deliveryActivity?.[0]?.status, "failed");
  assert.equal(diagnoseTrace(makeDetail("deploy", events, { delivery: "confirmed" })).healthy, true);
  assert.equal(diagnoseTrace(makeDetail("deploy", events, { delivery: "confirmed", live: "rolled_back" })).healthy, false);
});
