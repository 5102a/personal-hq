import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadWorkOrder } from "../src/config/loader.js";
import {
  decomposeRequirement,
  listCandidateWorkOrders,
  listQueuedWorkOrders,
} from "../src/delivery/decompose.js";
import { saveRequirement } from "../src/delivery/requirements.js";
import { saveRunState, writeJsonAtomic } from "../src/engine/gate.js";
import { createFactoryKernel } from "../src/kernel/index.js";
import { ExceptionCenter } from "../src/runtime/exceptions.js";
import { QuietNotifier, type QuietNotification } from "../src/runtime/notifier.js";
import type { RunState } from "../src/types.js";

function createTestKernel(t: { after: (fn: () => void) => void }, prefix = "sf-v07-m2-") {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
  return { homeDir, kernel };
}

function writeSyntheticRunState(opts: {
  runsDir: string;
  configPath: string;
  factoryId: string;
  projectId: string;
  requirementId?: string;
  specId: string;
  specPath: string;
  runId: string;
  status: RunState["status"];
  currentStage?: RunState["currentStage"];
  startedAt: string;
  updatedAt?: string;
  error?: string | null;
  wait?: RunState["wait"];
}) {
  const runDir = path.join(opts.runsDir, opts.runId);
  fs.mkdirSync(runDir, { recursive: true });
  const state: RunState = {
    apiVersion: "software-factory/v1",
    kind: "RunState",
    runId: opts.runId,
    factoryId: opts.factoryId,
    projectId: opts.projectId,
    requirementId: opts.requirementId ?? opts.specId,
    specId: opts.specId,
    specPath: opts.specPath,
    configPath: opts.configPath,
    status: opts.status,
    currentStage: opts.currentStage ?? "build",
    approved: false,
    startedAt: opts.startedAt,
    updatedAt: opts.updatedAt ?? opts.startedAt,
    targetRepo: opts.runsDir,
    baseBranch: "main",
    worktreeBranch: `factory/${opts.runId}`,
    worktreePath: runDir,
    worktreeCreated: false,
    plan: null,
    repairRound: 0,
    consecutiveSameCauseFailures: 0,
    lastFailureFingerprint: null,
    builderRouteIndex: 0,
    providersUsed: ["mock"],
    lastChecks: [],
    lastReview: null,
    commitSha: null,
    warnings: [],
    error: opts.error ?? null,
    ...(opts.wait ? { wait: opts.wait } : {}),
  };
  saveRunState(runDir, state);
  return runDir;
}

test("ExceptionCenter aggregates paused, failed, blocked, reconciliation, breaker, and watchdog items with persistent ack/resolve", async (t) => {
  const { homeDir, kernel } = createTestKernel(t, "sf-exc-");
  const f1 = kernel.factories.create({ id: "factory-a", transportMode: "local-only" });
  const f2 = kernel.factories.create({ id: "factory-b", transportMode: "local-only" });
  kernel.projects.upsert({ id: "proj-a", repo: homeDir }, f1.id);
  kernel.projects.upsert({ id: "proj-b", repo: homeDir }, f2.id);

  // Disable factory-b in registry via direct yaml edit? Let's keep both enabled to test cross-factory scan,
  // and register a disabled factory-c to verify disabled factories are skipped.
  const fDisabled = kernel.factories.create({ id: "factory-disabled", transportMode: "local-only" });
  kernel.projects.upsert({ id: "proj-c", repo: homeDir }, fDisabled.id);
  const specDisabled = kernel.factories.createSpec(fDisabled.id, { id: "spec-disabled", project: "proj-c" });
  writeSyntheticRunState({
    runsDir: fDisabled.runsDir,
    configPath: fDisabled.configPath,
    factoryId: fDisabled.id,
    projectId: "proj-c",
    specId: "spec-disabled",
    specPath: specDisabled.specPath,
    runId: "run-disabled-failed",
    status: "failed_error",
    startedAt: "2026-01-01T00:00:00.000Z",
    error: "Should be ignored because factory is disabled",
  });
  // Disable factory-disabled in registry
  const regPath = path.join(homeDir, "registry.yaml");
  fs.writeFileSync(
    regPath,
    fs.readFileSync(regPath, "utf8").replace(/id: factory-disabled([\s\S]*?)enabled: true/, "id: factory-disabled$1enabled: false"),
    "utf8"
  );

  const specA = kernel.factories.createSpec(f1.id, { id: "spec-a", project: "proj-a", requirementId: "req-1" });
  const specB = kernel.factories.createSpec(f2.id, { id: "spec-b", project: "proj-b", requirementId: "req-2" });

  const nowMs = Date.parse("2026-01-02T12:00:00.000Z");

  // (a) paused_for_approval
  writeSyntheticRunState({
    runsDir: f1.runsDir,
    configPath: f1.configPath,
    factoryId: f1.id,
    projectId: "proj-a",
    requirementId: "req-1",
    specId: "spec-a",
    specPath: specA.specPath,
    runId: "run-paused",
    status: "paused_for_approval",
    currentStage: "plan",
    startedAt: "2026-01-02T11:00:00.000Z",
    wait: {
      reason: "yellow_gate_approval",
      approvalId: "appr-1",
      since: "2026-01-02T11:05:00.000Z",
      gaps: [],
    },
  });

  // (b) needs_reconciliation via reconciliation.json
  const recRunDir = writeSyntheticRunState({
    runsDir: f1.runsDir,
    configPath: f1.configPath,
    factoryId: f1.id,
    projectId: "proj-a",
    requirementId: "req-1",
    specId: "spec-a",
    specPath: specA.specPath,
    runId: "run-reconcile",
    status: "running",
    currentStage: "build",
    startedAt: "2026-01-02T10:00:00.000Z",
  });
  writeJsonAtomic(path.join(recRunDir, "reconciliation.json"), {
    runId: "run-reconcile",
    factoryId: f1.id,
    classification: "needs_reconciliation",
    reason: "Process died mid-build with dirty worktree",
    dirtyFiles: ["src/index.ts"],
    sideEffectsCount: 2,
    lastStage: "build",
    suggestedActions: ["replan", "discard_and_retry"],
    detectedAt: "2026-01-02T10:30:00.000Z",
  });

  // (c) blocked waiting_inputs exceeding threshold + fresh waiting_inputs that must NOT appear
  writeSyntheticRunState({
    runsDir: f1.runsDir,
    configPath: f1.configPath,
    factoryId: f1.id,
    projectId: "proj-a",
    specId: "spec-a",
    specPath: specA.specPath,
    runId: "run-wait-old",
    status: "waiting_inputs",
    currentStage: "intake",
    startedAt: "2026-01-02T10:00:00.000Z",
    wait: {
      reason: "dependencies",
      since: "2026-01-02T10:15:00.000Z",
      gaps: [{ owner: "spec-upstream", inputs: ["spec-upstream"] }],
    },
  });
  writeSyntheticRunState({
    runsDir: f1.runsDir,
    configPath: f1.configPath,
    factoryId: f1.id,
    projectId: "proj-a",
    specId: "spec-a",
    specPath: specA.specPath,
    runId: "run-wait-fresh",
    status: "waiting_inputs",
    currentStage: "intake",
    startedAt: "2026-01-02T11:55:00.000Z",
    wait: {
      reason: "resources",
      since: "2026-01-02T11:55:00.000Z",
      gaps: [{ owner: "host", inputs: ["gpu-slot"] }],
    },
  });

  // (d) failed run in factory-b
  writeSyntheticRunState({
    runsDir: f2.runsDir,
    configPath: f2.configPath,
    factoryId: f2.id,
    projectId: "proj-b",
    requirementId: "req-2",
    specId: "spec-b",
    specPath: specB.specPath,
    runId: "run-failed-b",
    status: "failed_error",
    currentStage: "verify",
    startedAt: "2026-01-02T11:30:00.000Z",
    error: "Deterministic test suite failed",
  });

  const center = new ExceptionCenter({
    kernel,
    homeDir,
    blockedWaitThresholdMs: 30 * 60_000,
    now: () => nowMs,
    getPoolSnapshot: () => ({
      updatedAt: "2026-01-02T11:50:00.000Z",
      circuits: {
        "openai-dev::gpt-5": {
          state: "open",
          consecutiveFailures: 3,
          tripCount: 1,
          cooldownUntil: "2026-01-02T12:10:00.000Z",
          lastError: "HTTP 429 rate limited",
          openedAt: "2026-01-02T11:50:00.000Z",
        },
        "claude-cli::sonnet": {
          state: "closed",
          consecutiveFailures: 0,
        },
      },
    }),
    getWatchdogAlerts: () => [
      {
        runId: "run-stalled-b",
        factoryId: f2.id,
        status: "stalled",
        stage: "build",
        message: "No heartbeat for 180s",
        detectedAt: "2026-01-02T11:58:00.000Z",
      },
      {
        runId: "run-healthy-b",
        factoryId: f2.id,
        status: "healthy",
      },
    ],
  });

  const items = center.list();
  assert.equal(items.some((i) => i.factoryId === "factory-disabled"), false);
  assert.equal(items.some((i) => i.runId === "run-wait-fresh"), false);
  assert.equal(items.some((i) => i.runId === "run-healthy-b"), false);

  const categories = new Set(items.map((i) => i.category));
  assert.deepEqual(categories, new Set([
    "approval_required",
    "needs_reconciliation",
    "blocked_wait",
    "run_failed",
    "circuit_open",
    "watchdog_stall",
  ]));

  assert.equal(center.list({ factoryId: f2.id }).length, 2);
  assert.equal(center.list({ category: "circuit_open" }).length, 1);

  const approvalItem = items.find((i) => i.category === "approval_required")!;
  // Hard guard: ExceptionCenter must NEVER bypass human approval
  await assert.rejects(center.resolve(approvalItem.id, "approve"), /cannot bypass human approval/i);
  await assert.rejects(center.resolve(approvalItem.id, "bypass_approval"), /cannot bypass human approval/i);

  const acked = center.acknowledge(approvalItem.id);
  assert.equal(acked.acknowledged, true);
  assert.equal(acked.resolved, false);

  const recItem = items.find((i) => i.category === "needs_reconciliation")!;
  let discardCalled = false;
  const resolvedRec = await center.resolve(recItem.id, "discard_reconciliation", {
    note: "Discarded stale worktree after inspection",
    onDiscardReconciliation: () => {
      discardCalled = true;
    },
  });
  assert.equal(discardCalled, true);
  assert.equal(resolvedRec.resolved, true);
  assert.equal(resolvedRec.acknowledged, true);

  const failedItem = items.find((i) => i.category === "run_failed")!;
  let capturedHint = "";
  const resolvedFailed = await center.resolve(failedItem.id, "replan_hint", {
    replanHint: "Split database migration into separate WorkOrder",
    onReplanHint: (_item, hint) => {
      capturedHint = hint;
    },
  });
  assert.equal(capturedHint, "Split database migration into separate WorkOrder");
  assert.equal(resolvedFailed.replanHint, "Split database migration into separate WorkOrder");

  // Re-open ExceptionCenter from disk and verify persisted ack/resolve state
  const reopened = new ExceptionCenter({ kernel, homeDir, now: () => nowMs });
  assert.equal(reopened.get(approvalItem.id)?.acknowledged, true);
  assert.equal(reopened.get(approvalItem.id)?.resolved, false);
  assert.equal(reopened.get(recItem.id)?.resolved, true);
  assert.equal(reopened.get(failedItem.id)?.replanHint, "Split database migration into separate WorkOrder");
  // Resolved items are excluded by default unless includeResolved=true
  assert.equal(reopened.list().some((i) => i.id === recItem.id), false);
  assert.equal(reopened.list({ includeResolved: true }).some((i) => i.id === recItem.id), true);
});

test("QuietNotifier filters noisy events, deduplicates within cooldown window, persists JSONL, and isolates sink errors", async (t) => {
  const { homeDir, kernel } = createTestKernel(t, "sf-notify-");
  let clock = Date.parse("2026-01-02T12:00:00.000Z");
  const deliveredToSink: QuietNotification[] = [];

  const notifier = new QuietNotifier({
    homeDir,
    kernel,
    dedupeWindowMs: 60_000,
    now: () => clock,
    sink: async (n) => {
      deliveredToSink.push(n);
      throw new Error("Simulated external webhook failure");
    },
  });
  t.after(() => notifier.dispose());

  // Noisy intermediate events MUST produce ZERO notifications
  kernel.eventBus.emit({ factoryId: "f1", sessionId: "r1", type: "session.created", payload: {} });
  kernel.eventBus.emit({ factoryId: "f1", sessionId: "r1", type: "stage.changed", payload: { stage: "plan" } });
  kernel.eventBus.emit({ factoryId: "f1", sessionId: "r1", type: "provider.invoked", payload: { providerId: "mock" } });
  kernel.eventBus.emit({ factoryId: "f1", sessionId: "r1", type: "agent.output", payload: { chunk: "hello" } });
  kernel.eventBus.emit({ factoryId: "f1", sessionId: "r1", type: "check.completed", payload: { allPassed: true } });
  kernel.eventBus.emit({
    factoryId: "f1",
    sessionId: "r-wait",
    type: "session.paused",
    payload: { reason: "dependencies", gaps: [{ owner: "upstream", inputs: ["wo-1"] }] },
  });
  assert.equal(notifier.notify({ kind: "scheduler.tick", message: "tick 1" }), null);
  assert.equal(notifier.list().length, 0);

  // 1) human_intervention_required via paused_for_approval & needs_reconciliation
  kernel.eventBus.emit({
    factoryId: "f1",
    sessionId: "r-appr",
    type: "session.paused",
    payload: { status: "paused_for_approval", reason: "yellow_gate_approval", approvalId: "ap-1", gaps: [] },
  });
  // Duplicate within 60s window is suppressed
  kernel.eventBus.emit({
    factoryId: "f1",
    sessionId: "r-appr",
    type: "session.paused",
    payload: { status: "paused_for_approval", reason: "yellow_gate_approval", approvalId: "ap-1", gaps: [] },
  });

  const recNotif = notifier.notify({
    kind: "needs_reconciliation",
    factoryId: "f1",
    runId: "r-rec",
    message: "Run r-rec requires manual reconciliation",
  });
  assert.equal(recNotif?.category, "human_intervention_required");

  // 2) critical_failure via session.failed & all-fallback circuit open
  kernel.eventBus.emit({
    factoryId: "f1",
    sessionId: "r-fail",
    type: "session.failed",
    payload: { status: "failed_error", error: "Build failed" },
  });
  const breakerNotif = notifier.notify({
    kind: "all_fallback_circuit_open",
    factoryId: "f1",
    message: "All fallback providers for builder role are open",
  });
  assert.equal(breakerNotif?.category, "critical_failure");

  // 3) delivery_completed via session.completed (passed)
  kernel.eventBus.emit({
    factoryId: "f1",
    sessionId: "r-done",
    type: "session.completed",
    payload: { status: "passed", commitSha: "abc123" },
  });

  // Advance clock past dedupeWindowMs and verify the same dedupeKey emits again
  clock += 61_000;
  const reEmitted = notifier.notify({
    kind: "needs_reconciliation",
    factoryId: "f1",
    runId: "r-rec",
    dedupeKey: recNotif!.dedupeKey,
    message: "Run r-rec still requires reconciliation",
  });
  assert.ok(reEmitted);

  const all = notifier.list();
  assert.equal(all.length, 6);
  assert.equal(deliveredToSink.length, 6);
  assert.equal(fs.existsSync(path.join(homeDir, "notifications.jsonl")), true);

  // Mark read + unreadOnly + persistence across reload
  assert.equal(notifier.markRead(all[0]!.id), true);
  assert.equal(notifier.list({ unreadOnly: true }).length, 5);
  assert.equal(notifier.list({ limit: 2 }).length, 2);

  const reloaded = new QuietNotifier({ homeDir, now: () => clock });
  assert.equal(reloaded.list({ unreadOnly: true }).length, 5);
  assert.equal(reloaded.markAllRead(), 5);
  assert.equal(reloaded.list({ unreadOnly: true }).length, 0);
});

test("decomposeRequirement generates valid WorkOrders with executionNodes dependencies and applies green vs yellow/red risk gate", async (t) => {
  const { homeDir, kernel } = createTestKernel(t, "sf-decompose-");
  const factory = kernel.factories.create({ id: "main-factory", transportMode: "local-only" });
  const repoDir = path.join(homeDir, "sample-repo");
  fs.mkdirSync(repoDir, { recursive: true });

  kernel.projects.upsert(
    {
      id: "web-app",
      repo: repoDir,
      allowedPaths: ["src/**", "tests/**"],
      forbiddenPaths: [".env*", "holdout/**"],
      riskLevel: "yellow",
    },
    factory.id
  );

  // Unknown project must fail validation
  await assert.rejects(
    decomposeRequirement({
      kernel,
      factoryId: factory.id,
      projectId: "nonexistent-project",
      requirementId: "req-missing",
      tasks: [{ goal: "Test" }],
    }),
    /not found/i
  );

  // Save requirement metadata and derive tasks from acceptance criteria when `tasks` omitted
  saveRequirement(factory.runsDir, factory.id, {
    projectId: "web-app",
    requirementId: "req-auth",
    title: "Add Auth",
    acceptance: ["Implement token verifier", "Add auth unit tests"],
  });

  const enqueuedCallbackRecords: string[] = [];
  const greenPlan = await decomposeRequirement({
    kernel,
    factoryId: factory.id,
    projectId: "web-app",
    requirementId: "req-auth",
    riskLevel: "green",
    onEnqueue: (record) => {
      enqueuedCallbackRecords.push(record.specId);
    },
  });

  assert.equal(greenPlan.requiresApproval, false);
  assert.equal(greenPlan.autoEnqueued, true);
  assert.equal(greenPlan.specs.length, 2);
  assert.equal(greenPlan.queued.length, 2);
  assert.equal(enqueuedCallbackRecords.length, 2);
  assert.equal(listQueuedWorkOrders(factory.runsDir, { requirementId: "req-auth" }).length, 2);

  // Verify generated green WorkOrders exist in specs/ and pass loadWorkOrder + kernel.factories.resolveSpec
  for (const s of greenPlan.specs) {
    assert.equal(s.status, "enqueued");
    assert.ok(s.specPath && fs.existsSync(s.specPath));
    const loaded = loadWorkOrder(s.specPath);
    assert.equal(loaded.metadata.requirementId, "req-auth");
    assert.equal(loaded.project, "web-app");
    const resolved = kernel.factories.resolveSpec(factory.id, s.specId);
    assert.equal(resolved.spec.metadata.id, s.specId);
  }

  // Explicit tasks with dependsOn -> executionNodes (kind: "work_order"), held for yellow/red risk gate
  const yellowPlan = await decomposeRequirement({
    kernel,
    factoryId: factory.id,
    projectId: "web-app",
    requirementId: "req-billing",
    riskLevel: "yellow",
    tasks: [
      {
        id: "billing-schema",
        title: "Create billing schema",
        goal: "Add invoice schema",
        allowedPaths: ["src/schema/**"],
      },
      {
        id: "billing-api",
        title: "Create billing endpoints",
        goal: "Implement invoice API",
        dependsOn: ["billing-schema"],
        testCommand: "node --test tests/billing.test.js",
      },
    ],
  });

  assert.equal(yellowPlan.requiresApproval, true);
  assert.equal(yellowPlan.autoEnqueued, false);
  assert.equal(yellowPlan.queued.length, 0);
  assert.equal(yellowPlan.candidates.length, 2);
  assert.equal(yellowPlan.specs.every((s) => s.status === "pending_approval"), true);

  // Yellow candidates MUST NOT be written to factory specs/
  assert.equal(fs.existsSync(path.join(factory.specsDir, "billing-schema.yaml")), false);
  assert.equal(fs.existsSync(path.join(factory.specsDir, "billing-api.yaml")), false);

  // Candidate YAML must still be valid WorkOrder schema with wired executionNodes
  const apiSpecPlan = yellowPlan.specs.find((s) => s.specId === "billing-api")!;
  assert.deepEqual(apiSpecPlan.executionNodes, [
    { id: "dep-billing-schema", kind: "work_order", specId: "billing-schema" },
  ]);
  assert.ok(apiSpecPlan.candidateYamlPath && fs.existsSync(apiSpecPlan.candidateYamlPath));
  const validatedCandidate = loadWorkOrder(apiSpecPlan.candidateYamlPath);
  assert.equal(validatedCandidate.metadata.requirementId, "req-billing");
  assert.deepEqual(validatedCandidate.executionNodes, [
    { id: "dep-billing-schema", kind: "work_order", specId: "billing-schema" },
  ]);

  const storedCandidates = listCandidateWorkOrders(factory.runsDir, {
    factoryId: factory.id,
    projectId: "web-app",
    requirementId: "req-billing",
    status: "pending_approval",
  });
  assert.equal(storedCandidates.length, 2);

  // ExceptionCenter surfaces pending_approval candidates for human review
  const center = new ExceptionCenter({ kernel, homeDir });
  const candidateExceptions = center.list({ category: "approval_required", requirementId: "req-billing" });
  assert.equal(candidateExceptions.length, 2);

  // Red riskLevel is also held in candidates/ and surfaced as critical approval_required
  const redPlan = await decomposeRequirement({
    kernel,
    factoryId: factory.id,
    projectId: "web-app",
    requirementId: "req-security",
    riskLevel: "red",
    tasks: [{ id: "rotate-keys", goal: "Rotate signing keys" }],
  });
  assert.equal(redPlan.requiresApproval, true);
  assert.equal(redPlan.autoEnqueued, false);
  assert.equal(fs.existsSync(path.join(factory.specsDir, "rotate-keys.yaml")), false);
  const redExceptions = center.list({ category: "approval_required", requirementId: "req-security" });
  assert.equal(redExceptions.length, 1);
  assert.equal(redExceptions[0]?.severity, "critical");

  // Green with autoEnqueue: false writes spec without enqueueing
  const noEnqueuePlan = await decomposeRequirement({
    kernel,
    factoryId: factory.id,
    projectId: "web-app",
    requirementId: "req-docs",
    riskLevel: "green",
    autoEnqueue: false,
    tasks: [{ id: "update-readme", goal: "Update README" }],
  });
  assert.equal(noEnqueuePlan.requiresApproval, false);
  assert.equal(noEnqueuePlan.autoEnqueued, false);
  assert.equal(noEnqueuePlan.queued.length, 0);
  assert.equal(noEnqueuePlan.specs[0]?.status, "created");
  assert.equal(fs.existsSync(path.join(factory.specsDir, "update-readme.yaml")), true);

  // Circular dependencies must be rejected cleanly
  await assert.rejects(
    decomposeRequirement({
      kernel,
      factoryId: factory.id,
      projectId: "web-app",
      requirementId: "req-cycle",
      riskLevel: "green",
      tasks: [
        { id: "cycle-a", goal: "Task A", dependsOn: ["cycle-b"] },
        { id: "cycle-b", goal: "Task B", dependsOn: ["cycle-a"] },
      ],
    }),
    /circular dependency/i
  );
});

test("approval reminders identify newer local passes without acting on old or unrelated runs", t => {
  const { homeDir, kernel } = createTestKernel(t, "sf-approval-history-");
  const factory = kernel.factories.create({ id: "sample", transportMode: "local-only" });
  const base = { runsDir: factory.runsDir, factoryId: factory.id, configPath: factory.configPath,
    projectId: "app", requirementId: "req", specId: "change", specPath: path.join(homeDir, "spec.yaml") };
  const since = "2026-01-01T10:00:00.000Z";
  const paused = writeSyntheticRunState({ ...base, runId: "waiting", status: "paused_for_approval", startedAt: since,
    wait: { reason: "yellow_gate_approval", approvalId: "pending", gaps: [], since } });
  const state = () => fs.readFileSync(path.join(paused, "state.json"), "utf8");
  const before = state();
  const center = new ExceptionCenter({ kernel, homeDir });
  const reminder = () => center.list({ category: "approval_required" }).find(it => it.runId === "waiting")!;
  const next = { ...base, status: "passed" as const, startedAt: "2026-01-01T11:00:00.000Z" };
  writeSyntheticRunState({ ...next, projectId: "other", runId: "another-project" });
  writeSyntheticRunState({ ...next, specId: "other", runId: "another-spec" });
  writeSyntheticRunState({ ...next, requirementId: "other", runId: "another-requirement" });
  assert.equal(reminder().metadata?.newerPassedRunId, undefined);
  writeSyntheticRunState({ ...next, runId: "latest" });
  assert.equal(reminder().metadata?.newerPassedRunId, "latest");
  assert.equal(reminder().metadata?.approvalId, "pending");
  assert.equal(reminder().resolved, false);
  assert.deepEqual(reminder().suggestedActions, ["inspect_logs"]);
  assert.equal(state(), before);
});
