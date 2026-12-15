import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { workflowStore } from "../src/delivery/workflows.js";
import { onboardProject } from "../src/onboarding/map.js";
import type { DeliveryTrace } from "../src/onboarding/model.js";
import { calibrateDecisions, type CalibrationRunRecord } from "../src/optimization/calibration.js";
import {
  evaluatePolicyOffline,
  PolicyManager,
  type OptimizationPolicy,
} from "../src/optimization/evaluator.js";
import { ExperienceStore } from "../src/optimization/experience.js";
import { adviseWorkflowOptimizations } from "../src/optimization/workflow-advisor.js";
import { recallAdrs } from "../src/state/adr-store.js";
import { readScopeSnapshot, writeScopeMemory, type ScopePathContext } from "../src/state/scoped-store.js";
import type { TraceDetail } from "../src/trace/api.js";
import type { TraceEvent } from "../src/trace/model.js";
import { projectTrace } from "../src/trace/project.js";
import type { DecisionExecutionResult, PipelineConfig } from "../src/types.js";

function makeTempDir(t: TestContext, prefix = "sf-opt-v09-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeEvent(
  runId: string,
  seq: number,
  overrides: Partial<TraceEvent> = {}
): TraceEvent {
  const ts = new Date(Date.parse("2026-06-01T00:00:00.000Z") + seq * 1000).toISOString();
  return {
    factoryId: "demo-factory",
    projectId: "proj-alpha",
    requirementId: "req-1",
    specId: "spec-core",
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
      requirementId: "req-1",
      specId: "spec-core",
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

function makePassingTrace(runId: string, role = "builder", provider = "codex", model = "gpt-6.3-astra"): TraceDetail {
  return makeTraceDetail(runId, [
    makeEvent(runId, 1, { type: "run.created", status: "running" }),
    makeEvent(runId, 2, {
      kind: "agent",
      spanId: "agent:build:1",
      parentSpanId: "run",
      stage: "build",
      nodeId: "build",
      role,
      providerId: provider,
      model,
      attempt: 1,
      type: "agent.passed",
      status: "passed",
      durationMs: 1200,
      costUsd: 0.05,
    }),
    makeEvent(runId, 3, {
      kind: "run",
      spanId: "run",
      type: "run.passed",
      status: "passed",
      local: "passed",
      durationMs: 1200,
    }),
  ]);
}

function makeFailingTrace(runId: string): TraceDetail {
  return makeTraceDetail(runId, [
    makeEvent(runId, 1, { type: "run.created", status: "running" }),
    makeEvent(runId, 2, {
      kind: "check",
      spanId: "check:scope:build",
      parentSpanId: "run",
      stage: "verify",
      nodeId: "scope-check",
      role: "builder",
      type: "check.failed",
      status: "failed",
      reason: "scope_violation",
      durationMs: 300,
    }),
    makeEvent(runId, 3, {
      kind: "run",
      spanId: "run",
      type: "run.failed",
      status: "failed",
      local: "failed",
      durationMs: 300,
    }),
  ]);
}

test("ExperienceStore enforces pending_review isolation, deduplication, governed approval, and exact rollback", (t) => {
  const homeDir = makeTempDir(t);
  const factoryRoot = path.join(homeDir, "factories", "demo-factory");
  const scopeCtx: ScopePathContext & { projectId: string } = {
    homeDir,
    factoryRoot,
    factoryId: "demo-factory",
    projectId: "proj-alpha",
  };

  const initialMemory = "# Project Alpha Memory\n\n- Always run unit tests before commit.\n";
  writeScopeMemory("project", "proj-alpha", scopeCtx, initialMemory, false);
  const exactInitialDisk = fs.readFileSync(
    readScopeSnapshot("project", "proj-alpha", scopeCtx).memoryPath,
    "utf8"
  );

  const store = new ExperienceStore(homeDir);
  const traces = [
    makePassingTrace("run-pass-1"),
    makePassingTrace("run-pass-2"),
    makeFailingTrace("run-fail-1"),
  ];

  const extracted = store.extractCandidates(traces, exactInitialDisk, []);
  assert.equal(extracted.length, 2);
  assert.ok(fs.existsSync(path.join(homeDir, "optimization", "experiences.json")));

  const lesson = extracted.find((c) => c.kind === "lesson");
  const antiPattern = extracted.find((c) => c.kind === "anti_pattern");
  assert.ok(lesson);
  assert.ok(antiPattern);
  assert.equal(lesson.status, "pending_review");
  assert.equal(antiPattern.status, "pending_review");
  assert.equal(lesson.targetType, "memory");
  assert.equal(antiPattern.targetType, "adr");
  assert.equal(lesson.sourceRunId, "run-pass-2");
  assert.equal(antiPattern.failureMode, "scope_violation");

  // Pending candidates MUST NEVER auto-write to memory.md or ADRs
  assert.equal(
    fs.readFileSync(readScopeSnapshot("project", "proj-alpha", scopeCtx).memoryPath, "utf8"),
    exactInitialDisk
  );
  assert.equal(recallAdrs(scopeCtx).length, 0);

  // Re-extracting same traces must deduplicate against pending candidates
  const dupRun = store.extractCandidates(traces, exactInitialDisk, []);
  assert.equal(dupRun.length, 0);

  // Deduplication against existing memory.md content
  const freshStore = new ExperienceStore(path.join(homeDir, "other-home"));
  const dupAgainstMem = freshStore.extractCandidates(
    [makePassingTrace("run-pass-1"), makePassingTrace("run-pass-2")],
    lesson.ruleText
  );
  assert.equal(dupAgainstMem.length, 0);

  // Approve lesson -> appends versioned entry to memory.md and captures rollbackSnapshot
  const approvedLesson = store.approve(lesson.id, scopeCtx);
  assert.equal(approvedLesson.status, "approved");
  assert.equal(approvedLesson.rollbackSnapshot?.targetType, "memory");
  const updatedMemory = fs.readFileSync(
    readScopeSnapshot("project", "proj-alpha", scopeCtx).memoryPath,
    "utf8"
  );
  assert.ok(updatedMemory.includes(initialMemory.trim()));
  assert.ok(updatedMemory.includes("[v1] Lesson:"));
  assert.ok(updatedMemory.includes(lesson.ruleText));

  // Deduplication against newly approved memory & existing ADRs
  const dupAfterApprove = store.extractCandidates(traces, updatedMemory, []);
  assert.equal(dupAfterApprove.length, 0);

  // Approve anti-pattern -> writes ADR
  const approvedAdr = store.approve(antiPattern.id, scopeCtx);
  assert.equal(approvedAdr.status, "approved");
  assert.equal(approvedAdr.rollbackSnapshot?.targetType, "adr");
  const activeAdrs = recallAdrs(scopeCtx);
  assert.equal(activeAdrs.length, 1);
  assert.ok(activeAdrs[0]!.decision.includes("scope_violation"));

  // Deduplicate against active ADRs in a fresh store
  const dupAgainstAdr = freshStore.extractCandidates([makeFailingTrace("run-fail-1")], "", activeAdrs);
  assert.equal(dupAgainstAdr.length, 0);

  // Rollback lesson -> restores EXACT pre-approval memory.md content
  const rolledBackLesson = store.rollback(lesson.id, scopeCtx);
  assert.equal(rolledBackLesson.status, "rolled_back");
  const restoredMemory = fs.readFileSync(
    readScopeSnapshot("project", "proj-alpha", scopeCtx).memoryPath,
    "utf8"
  );
  assert.equal(restoredMemory, exactInitialDisk);

  // Rollback anti-pattern -> deprecates created ADR cleanly
  const rolledBackAdr = store.rollback(antiPattern.id, scopeCtx);
  assert.equal(rolledBackAdr.status, "rolled_back");
  assert.equal(recallAdrs(scopeCtx).length, 0);
  const allAdrsIncludingInactive = recallAdrs(scopeCtx, { includeInactive: true });
  assert.equal(allAdrsIncludingInactive.length, 1);
  assert.equal(allAdrsIncludingInactive[0]!.status, "deprecated");

  // Reject lifecycle
  const singleFail = store.extractCandidates([
    makeTraceDetail("run-timeout-1", [
      makeEvent("run-timeout-1", 1, { type: "run.created", status: "running" }),
      makeEvent("run-timeout-1", 2, {
        kind: "agent",
        spanId: "agent:plan:1",
        parentSpanId: "run",
        stage: "plan",
        nodeId: "plan",
        role: "planner",
        type: "agent.failed",
        status: "failed",
        reason: "timeout",
        durationMs: 5000,
      }),
      makeEvent("run-timeout-1", 3, {
        kind: "run",
        spanId: "run",
        type: "run.failed",
        status: "failed",
        local: "failed",
        durationMs: 5000,
      }),
    ]),
  ]);
  assert.equal(singleFail.length, 1);
  const rejected = store.reject(singleFail[0]!.id, "One-off network hiccup");
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.rejectionReason, "One-off network hiccup");
});

test("adviseWorkflowOptimizations flags bottlenecks, high-rework nodes, and redundant nodes and saves non-active draft", async (t) => {
  const root = makeTempDir(t, "sf-advisor-");
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, "SOP.md"), "- 单元测试\n- 构建");
  fs.writeFileSync(path.join(repo, "Makefile"), "test:\n\techo ok\nbuild:\n\techo ok\n");

  const deliveryTrace = (requirementId: string): DeliveryTrace => ({
    requirementId,
    events: ["test", "build"].map((step) => ({ step, status: "passed", evidenceRef: "proof" })),
  });
  const checkOptions = {
    projectId: "web",
    repo,
    history: [deliveryTrace("train")],
    replay: [deliveryTrace("heldout")],
  };
  const { tree } = await onboardProject(checkOptions);
  const pipeline: PipelineConfig = {
    apiVersion: "software-factory/v1",
    kind: "PipelineConfig",
    metadata: { id: "ci", name: "CI Pipeline" },
    limits: { maxRepairRounds: 1 },
  };

  const makeRun = (runId: string, testAttempts: number): TraceDetail => {
    const events: TraceEvent[] = [
      makeEvent(runId, 1, { type: "run.created", status: "running" }),
      makeEvent(runId, 2, {
        kind: "stage",
        spanId: "stage:build",
        parentSpanId: "run",
        stage: "build",
        nodeId: "build",
        type: "stage.started",
        status: "running",
      }),
      makeEvent(runId, 3, {
        kind: "agent",
        spanId: "agent:build:1",
        parentSpanId: "stage:build",
        stage: "build",
        nodeId: "build",
        role: "builder",
        type: "agent.passed",
        status: "passed",
        attempt: 1,
        durationMs: 8000,
      }),
    ];
    let seq = 4;
    for (let a = 1; a <= testAttempts; a++) {
      const isLast = a === testAttempts;
      events.push(
        makeEvent(runId, seq++, {
          kind: "check",
          spanId: `check:test:${a}`,
          parentSpanId: "run",
          stage: "verify",
          nodeId: "test",
          type: isLast ? "check.passed" : "check.failed",
          status: isLast ? "passed" : "failed",
          attempt: a,
          durationMs: 400,
        })
      );
    }
    events.push(
      makeEvent(runId, seq++, {
        kind: "check",
        spanId: "check:legacy-lint",
        parentSpanId: "run",
        stage: "verify",
        nodeId: "legacy-lint",
        type: "check.skipped",
        status: "skipped",
        durationMs: 0,
      }),
      makeEvent(runId, seq++, {
        kind: "run",
        spanId: "run",
        type: "run.passed",
        status: "passed",
        local: "passed",
        durationMs: 8000 + testAttempts * 400,
      })
    );
    return makeTraceDetail(runId, events);
  };

  const traces = [makeRun("r1", 2), makeRun("r2", 2)];
  const store = workflowStore(root, "sample", "web");

  let saveDraftCalls = 0;
  const reportViaInjected = await adviseWorkflowOptimizations({
    traces,
    tree,
    checkOptions,
    pipeline,
    saveDraft: async (draft, opts, cfg) => {
      saveDraftCalls++;
      return store.save(draft, opts, cfg);
    },
  });

  assert.equal(reportViaInjected.activated, false);
  assert.equal(saveDraftCalls, 1);

  const bottleneck = reportViaInjected.recommendations.find(
    (r) => r.category === "bottleneck" && r.targetId === "build"
  );
  const rework = reportViaInjected.recommendations.find(
    (r) => r.category === "high_rework" && r.targetId === "test"
  );
  const redundant = reportViaInjected.recommendations.find(
    (r) => r.category === "redundant_node" && r.targetId === "legacy-lint"
  );

  assert.ok(bottleneck);
  assert.ok(rework);
  assert.equal(rework.evidence.avgAttempts, 2);
  assert.ok(redundant);
  assert.equal(redundant.evidence.skipRate, 1);

  assert.equal(reportViaInjected.candidatePipeline?.limits?.maxRepairRounds, 3);
  const saved = reportViaInjected.savedDraft as { active: boolean; version: string };
  assert.equal(saved.active, false);
  assert.equal(store.list().every((rev) => rev.active === false), true);

  // Also test built-in storeTarget path saving a non-active draft directly
  const reportViaStoreTarget = await adviseWorkflowOptimizations({
    traces,
    tree,
    checkOptions,
    pipeline,
    storeTarget: { configDir: root, factoryId: "sample", projectId: "web" },
  });
  assert.equal(reportViaStoreTarget.activated, false);
  assert.equal(store.list().every((rev) => rev.active === false), true);
});

test("calibrateDecisions computes exact FPR, FNR, confidence buckets, honest cost, and threshold hints", () => {
  const makeDecision = (
    gateId: string,
    confidence: number,
    needsReview: boolean,
    elapsedMs: number,
    knownCostUsd: number | null
  ): DecisionExecutionResult => ({
    gateId,
    unitId: "fast-gate",
    strategy: "direct",
    downstream: "advisory",
    status: needsReview ? "review" : "decided",
    decision: needsReview ? null : true,
    confidence,
    needsReview,
    advice: needsReview ? "human_review" : "proceed",
    matchedAdrIds: [],
    results: [],
    callsUsed: 1,
    elapsedMs,
    knownCostUsd,
    reason: needsReview ? "Routed to review." : "Auto-decided.",
    createdAt: "2026-06-01T00:00:00.000Z",
  });

  // Scenario A: High FPR at [0.7-0.85) -> recommends raising minConfidence above 0.80
  const highFpRuns: CalibrationRunRecord[] = [
    // TP in [0.85-1.0]
    {
      state: {
        runId: "r1",
        status: "passed",
        decisions: [makeDecision("g1", 0.92, false, 100, 0.01)],
      },
    },
    // TP in [0.85-1.0]
    {
      state: {
        runId: "r2",
        status: "passed",
        decisions: [makeDecision("g1", 0.88, false, 120, 0.02)],
      },
    },
    // FP in [0.7-0.85): auto-confirmed (needsReview=false), failed downstream
    {
      state: {
        runId: "r3",
        status: "failed_error",
        decisions: [makeDecision("g1", 0.81, false, 140, null)],
      },
    },
    // FP in [0.7-0.85): auto-confirmed, rejected by human confirmation
    {
      state: {
        runId: "r4",
        status: "passed",
        decisions: [makeDecision("g1", 0.83, false, 160, 0.03)],
        confirmations: { g1: { status: "rejected", source: "human" } },
      },
    },
    // FN in [0.5-0.7): escalated (needsReview=true), human approved cleanly
    {
      state: {
        runId: "r5",
        status: "passed",
        decisions: [makeDecision("g1", 0.62, true, 80, null)],
        operatorActions: ["approve"],
      },
    },
    // TN in [0.5-0.7): escalated (needsReview=true), human rejected
    {
      state: {
        runId: "r6",
        status: "failed_error",
        decisions: [makeDecision("g1", 0.58, true, 120, 0.01)],
        confirmations: { g1: { status: "rejected", source: "human" } },
      },
    },
    // Pending/unknown run -> excluded from totalEvaluated
    {
      state: {
        runId: "r7",
        status: "running",
        decisions: [makeDecision("g1", 0.75, false, 90, 0.01)],
      },
    },
  ];

  const reportA = calibrateDecisions({ runs: highFpRuns, currentMinConfidence: 0.8 });
  assert.equal(reportA.totalEvaluated, 6);
  assert.equal(reportA.unevaluatedCount, 1);
  assert.equal(reportA.truePositiveCount, 2);
  assert.equal(reportA.trueNegativeCount, 1);
  assert.equal(reportA.falsePositiveCount, 2);
  assert.equal(reportA.falseNegativeCount, 1);
  assert.equal(reportA.falsePositiveRate, Number((2 / 6).toFixed(4)));
  assert.equal(reportA.falseNegativeRate, Number((1 / 6).toFixed(4)));
  assert.equal(reportA.avgElapsedMs, 120);
  assert.equal(reportA.totalKnownCostUsd, 0.07);
  assert.equal(reportA.unreportedCount, 2);

  const bLow = reportA.confidenceBuckets.find((b) => b.range === "[0.5-0.7)")!;
  const bMid = reportA.confidenceBuckets.find((b) => b.range === "[0.7-0.85)")!;
  const bHigh = reportA.confidenceBuckets.find((b) => b.range === "[0.85-1.0]")!;
  assert.equal(bLow.count, 2);
  assert.equal(bLow.accurateCount, 1);
  assert.equal(bLow.falseNegativeCount, 1);
  assert.equal(bMid.count, 2);
  assert.equal(bMid.accurateCount, 0);
  assert.equal(bMid.falsePositiveCount, 2);
  assert.equal(bHigh.count, 2);
  assert.equal(bHigh.accurateCount, 2);
  assert.equal(bHigh.accuracy, 1);

  assert.ok(reportA.recommendedMinConfidence > 0.8);
  assert.ok(reportA.thresholdHints.some((h) => h.includes("Raise minConfidence")));

  // Scenario B: High FNR (escalated at 0.76-0.78 while human approved all) -> recommends lowering threshold
  const highFnRuns: CalibrationRunRecord[] = [
    {
      state: {
        runId: "fn1",
        status: "passed",
        decisions: [makeDecision("g1", 0.76, true, 100, 0.01)],
        operatorActions: ["approve"],
      },
    },
    {
      state: {
        runId: "fn2",
        status: "passed",
        decisions: [makeDecision("g1", 0.78, true, 100, 0.01)],
        operatorActions: ["approve"],
      },
    },
    {
      state: {
        runId: "tp1",
        status: "passed",
        decisions: [makeDecision("g1", 0.91, false, 100, 0.01)],
      },
    },
  ];
  const reportB = calibrateDecisions({ runs: highFnRuns, currentMinConfidence: 0.85 });
  assert.equal(reportB.falsePositiveCount, 0);
  assert.equal(reportB.falseNegativeCount, 2);
  assert.ok(reportB.recommendedMinConfidence < 0.85);
  assert.ok(reportB.thresholdHints.some((h) => h.includes("Lower minConfidence")));
});

test("evaluatePolicyOffline replays dataset without side effects and PolicyManager enforces readiness + confirm + rollback", async (t) => {
  const homeDir = makeTempDir(t, "sf-eval-");

  const makeRunWithCheck = (
    runId: string,
    opts: { passed: boolean; repairAttempt?: number; skipLintCost?: number }
  ): TraceDetail => {
    const events: TraceEvent[] = [
      makeEvent(runId, 1, { type: "run.created", status: "running" }),
      makeEvent(runId, 2, {
        kind: "agent",
        spanId: "agent:build:1",
        parentSpanId: "run",
        stage: "build",
        nodeId: "build",
        role: "builder",
        attempt: opts.repairAttempt ?? 1,
        type: opts.passed ? "agent.passed" : "agent.failed",
        status: opts.passed ? "passed" : "failed",
        durationMs: 1000,
        costUsd: 0.1,
      }),
      makeEvent(runId, 3, {
        kind: "check",
        spanId: "check:redundant-lint",
        parentSpanId: "run",
        stage: "verify",
        nodeId: "redundant-lint",
        type: "check.passed",
        status: "passed",
        durationMs: 300,
        ...(opts.skipLintCost !== undefined ? { costUsd: opts.skipLintCost } : {}),
      }),
      makeEvent(runId, 4, {
        kind: "run",
        spanId: "run",
        type: opts.passed ? "run.passed" : "run.failed",
        status: opts.passed ? "passed" : "failed",
        local: opts.passed ? "passed" : "failed",
        durationMs: 1300,
      }),
    ];
    return makeTraceDetail(runId, events);
  };

  const invalidTrace = makeTraceDetail(
    "invalid-1",
    [makeEvent("invalid-1", 1, { type: "run.created", status: "running" })],
    {},
    { issues: ["receipt_mismatch"], complete: false }
  );

  const baselinePolicy: OptimizationPolicy = {
    id: "policy-baseline",
    name: "Baseline",
    maxRepairRounds: 2,
  };
  const candidatePolicy: OptimizationPolicy = {
    id: "policy-fast",
    name: "Fast Candidate",
    maxRepairRounds: 2,
    skipNodes: ["redundant-lint"],
  };

  const evalReport = await evaluatePolicyOffline({
    dataset: [
      makeRunWithCheck("eval-1", { passed: true, skipLintCost: 0.02 }),
      makeRunWithCheck("eval-2", { passed: true, skipLintCost: 0.02 }),
      invalidTrace,
    ],
    baselinePolicy,
    candidatePolicy,
  });

  assert.equal(evalReport.policyId, "policy-fast");
  assert.equal(evalReport.sampleCount, 3);
  assert.equal(evalReport.validSampleCount, 2);
  assert.equal(evalReport.successRateBaseline, 1);
  assert.equal(evalReport.successRateCandidate, 1);
  assert.equal(evalReport.successRateDelta, 0);
  assert.equal(evalReport.avgLatencyDeltaMs, -300);
  assert.equal(evalReport.knownCostDeltaUsd, -0.04);
  assert.equal(evalReport.unreportedCostCount, 0);

  // Also test honest unreported cost tracking with custom simulateRun
  const partialCostReport = await evaluatePolicyOffline({
    dataset: [makePassingTrace("c1"), makePassingTrace("c2")],
    baselinePolicy,
    candidatePolicy,
    simulateRun: (sample, policy) => ({
      success: policy.id === "policy-fast" ? true : sample.trace.summary.runId === "c1",
      latencyMs: policy.id === "policy-fast" ? 500 : 1000,
      interventions: policy.id === "policy-fast" ? 0 : 1,
      knownCostUsd: sample.trace.summary.runId === "c1" ? 0.05 : null,
    }),
  });
  assert.equal(partialCostReport.successRateBaseline, 0.5);
  assert.equal(partialCostReport.successRateCandidate, 1);
  assert.equal(partialCostReport.successRateDelta, 0.5);
  assert.equal(partialCostReport.avgLatencyDeltaMs, -500);
  assert.equal(partialCostReport.interventionRateDelta, -1);
  assert.equal(partialCostReport.unreportedCostCount, 1);
  assert.equal(partialCostReport.knownCostDeltaUsd, 0);

  // PolicyManager lifecycle governance
  const manager = new PolicyManager(homeDir);
  const regBase = manager.registerPolicy(baselinePolicy);
  const regCand = manager.registerPolicy(candidatePolicy);
  assert.equal(regBase.mode, "disabled");
  assert.equal(regCand.mode, "disabled");
  manager.recordEvaluation(candidatePolicy.id, evalReport);

  // Move candidate to shadow
  const shadowed = manager.setMode(candidatePolicy.id, "shadow", {
    readinessReady: false,
    readinessReason: "Only 2 runs observed; need 10.",
  });
  assert.equal(shadowed.mode, "shadow");
  assert.equal(manager.getActivePolicy(), undefined);

  // Cold-start hard block: activation MUST reject when readinessReady !== true
  assert.throws(
    () =>
      manager.setMode(candidatePolicy.id, "active", {
        readinessReady: false,
        readinessReason: "cold start",
        confirm: true,
      }),
    /readiness gate is not ready/
  );

  // Maintenance confirmation hard gate: MUST reject when confirm !== true
  assert.throws(
    () =>
      manager.setMode(candidatePolicy.id, "active", {
        readinessReady: true,
        confirm: false,
      }),
    /confirm: true/
  );

  // Activate baseline first so we can verify previousActivePolicyId rollback
  manager.setMode(baselinePolicy.id, "active", { readinessReady: true, confirm: true });
  assert.equal(manager.getActivePolicy()?.policy.id, baselinePolicy.id);

  // Activate candidate with both readinessReady: true and confirm: true
  const activated = manager.setMode(candidatePolicy.id, "active", {
    readinessReady: true,
    confirm: true,
  });
  assert.equal(activated.mode, "active");
  assert.equal(activated.previousActivePolicyId, baselinePolicy.id);
  assert.equal(manager.getActivePolicy()?.policy.id, candidatePolicy.id);

  // Instant rollback restores previous active policy
  const rolledBack = manager.rollback(candidatePolicy.id);
  assert.equal(rolledBack.mode, "rolled_back");
  assert.equal(manager.getActivePolicy()?.policy.id, baselinePolicy.id);

  // Rollback the baseline (which had previousActivePolicyId: null) -> reverts to disabled (no active policy)
  const rolledBackBase = manager.rollback();
  assert.equal(rolledBackBase.mode, "rolled_back");
  assert.equal(manager.getActivePolicy(), undefined);
  assert.ok(fs.existsSync(path.join(homeDir, "optimization", "policies.json")));
});
