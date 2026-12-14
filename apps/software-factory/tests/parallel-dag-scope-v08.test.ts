import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import {
  annotateDagCriticalPath,
  getReadyTasks,
  getTransitiveDependents,
  validateDag,
  type DagTaskNode,
  type DagTaskStatus,
  type ParallelPlan,
} from "../src/parallel/dag.js";
import {
  detectScopeOverlaps,
  globsOverlap,
  resolveScopeOverlaps,
  ScopeLockManager,
} from "../src/parallel/scope-locks.js";

function makeTempHome(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-parallel-v08-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makePlan(
  nodes: DagTaskNode[],
  failurePolicy: ParallelPlan["failurePolicy"] = "isolate"
): ParallelPlan {
  return {
    planId: "plan-v08-test",
    factoryId: "factory-1",
    projectId: "proj-1",
    requirementId: "req-1",
    failurePolicy,
    nodes,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("Parallel Task DAG (v0.8)", () => {
  it("rejects empty ids, duplicate ids, missing dependencies, and cycles with structured path", () => {
    const missingAndDup = validateDag([
      { id: "a", dependsOn: ["missing-dep"] },
      { id: "a", dependsOn: [] },
      { id: "   ", dependsOn: [] },
    ]);
    assert.equal(missingAndDup.valid, false);
    assert.deepEqual(missingAndDup.topoOrder, []);
    assert.ok(missingAndDup.errors.some((e) => e.includes("missing dependency")));
    assert.ok(missingAndDup.errors.some((e) => e.includes("Duplicate task node id")));
    assert.ok(missingAndDup.errors.some((e) => e.includes("empty id")));

    const cyclic = validateDag([
      { id: "root", dependsOn: [] },
      { id: "a", dependsOn: ["root", "c"] },
      { id: "b", dependsOn: ["a"] },
      { id: "c", dependsOn: ["b"] },
      { id: "tail", dependsOn: ["c"] },
    ]);
    assert.equal(cyclic.valid, false);
    assert.ok(cyclic.cycle);
    assert.equal(cyclic.cycle[0], cyclic.cycle[cyclic.cycle.length - 1]);
    assert.deepEqual(cyclic.cycle, ["a", "b", "c", "a"]);

    const selfLoop = validateDag([{ id: "solo", dependsOn: ["solo"] }]);
    assert.equal(selfLoop.valid, false);
    assert.deepEqual(selfLoop.cycle, ["solo", "solo"]);
  });

  it("topologically sorts a diamond DAG and progresses getReadyTasks cleanly", () => {
    const nodes: DagTaskNode[] = [
      { id: "root", dependsOn: [] },
      { id: "api", dependsOn: ["root"] },
      { id: "ui", dependsOn: ["root"] },
      { id: "verify", dependsOn: ["api", "ui"], joinGate: true },
    ];
    const validation = validateDag(nodes);
    assert.equal(validation.valid, true);
    assert.equal(validation.topoOrder[0], "root");
    assert.equal(validation.topoOrder[3], "verify");

    const plan = makePlan(nodes, "isolate");
    const state: Record<string, DagTaskStatus> = {
      root: "pending",
      api: "pending",
      ui: "pending",
      verify: "pending",
    };

    assert.deepEqual(
      getReadyTasks(plan, state).map((n) => n.id),
      ["root"]
    );

    state.root = "passed";
    assert.deepEqual(
      getReadyTasks(plan, state).map((n) => n.id),
      ["api", "ui"]
    );

    state.api = "passed";
    state.ui = "running";
    assert.deepEqual(
      getReadyTasks(plan, state).map((n) => n.id),
      []
    );

    state.ui = "passed";
    assert.deepEqual(
      getReadyTasks(plan, state).map((n) => n.id),
      ["verify"]
    );
  });

  it("honors isolate vs fail_fast failure policies and implicit joinGate barrier", () => {
    const nodes: DagTaskNode[] = [
      { id: "branch-a1", dependsOn: [] },
      { id: "branch-a2", dependsOn: ["branch-a1"] },
      { id: "branch-b1", dependsOn: [] },
      { id: "branch-b2", dependsOn: ["branch-b1"] },
      { id: "final-gate", dependsOn: [], joinGate: true },
    ];

    const isolatedPlan = makePlan(nodes, "isolate");
    const stateIso: Record<string, DagTaskStatus> = {
      "branch-a1": "failed",
      "branch-a2": "pending",
      "branch-b1": "passed",
      "branch-b2": "pending",
      "final-gate": "pending",
    };
    // branch-a2 stays blocked on failed branch-a1; final-gate waits for all non-descendants;
    // unrelated branch-b2 continues in isolate mode.
    assert.deepEqual(
      getReadyTasks(isolatedPlan, stateIso).map((n) => n.id),
      ["branch-b2"]
    );

    const failFastPlan = makePlan(nodes, "fail_fast");
    assert.deepEqual(getReadyTasks(failFastPlan, stateIso), []);

    // Once all prior tasks pass, an implicit joinGate (dependsOn: []) becomes ready.
    const allPassedBeforeGate: Record<string, DagTaskStatus> = {
      "branch-a1": "passed",
      "branch-a2": "passed",
      "branch-b1": "passed",
      "branch-b2": "passed",
      "final-gate": "pending",
    };
    assert.deepEqual(
      getReadyTasks(isolatedPlan, allPassedBeforeGate).map((n) => n.id),
      ["final-gate"]
    );
  });

  it("computes transitive dependents for selective rollback without touching siblings", () => {
    const nodes: DagTaskNode[] = [
      { id: "root", dependsOn: [] },
      { id: "feat-a", dependsOn: ["root"] },
      { id: "feat-a-test", dependsOn: ["feat-a"] },
      { id: "feat-a-docs", dependsOn: ["feat-a"] },
      { id: "feat-a-deploy", dependsOn: ["feat-a-test", "feat-a-docs"] },
      { id: "feat-b", dependsOn: ["root"] },
      { id: "feat-b-test", dependsOn: ["feat-b"] },
    ];

    const closure = getTransitiveDependents(nodes, "feat-a");
    assert.deepEqual(closure, ["feat-a-test", "feat-a-docs", "feat-a-deploy"]);
    assert.ok(!closure.includes("feat-a"));
    assert.ok(!closure.includes("feat-b"));
    assert.ok(!closure.includes("feat-b-test"));
    assert.deepEqual(getTransitiveDependents(nodes, "non-existent"), []);
  });

  it("annotates critical path, total duration, and slack across DAG branches", () => {
    const nodes: DagTaskNode[] = [
      { id: "setup", dependsOn: [], estimatedDurationMs: 100 },
      { id: "fast", dependsOn: ["setup"], estimatedDurationMs: 150 },
      { id: "slow", dependsOn: ["setup"], estimatedDurationMs: 500 },
      { id: "join", dependsOn: ["fast", "slow"], estimatedDurationMs: 50 },
    ];

    const cpm = annotateDagCriticalPath(nodes);
    assert.deepEqual(cpm.criticalPathIds, ["setup", "slow", "join"]);
    assert.equal(cpm.totalEstimatedMs, 650);
    assert.equal(cpm.slackById.setup, 0);
    assert.equal(cpm.slackById.slow, 0);
    assert.equal(cpm.slackById.join, 0);
    assert.equal(cpm.slackById.fast, 350);

    // Explicit durationsMs overrides node.estimatedDurationMs
    const overridden = annotateDagCriticalPath(nodes, { fast: 800 });
    assert.deepEqual(overridden.criticalPathIds, ["setup", "fast", "join"]);
    assert.equal(overridden.totalEstimatedMs, 950);
    assert.equal(overridden.slackById.slow, 300);
  });
});

describe("Static Write-Scope Overlap & Resolution (v0.8)", () => {
  it("evaluates conservative glob intersections accurately", () => {
    assert.equal(globsOverlap("src/api/**", "src/ui/**"), false);
    assert.equal(globsOverlap("src/api/**", "src/api/users.ts"), true);
    assert.equal(globsOverlap("src/api/*.ts", "src/api/nested/*.ts"), false);
    assert.equal(globsOverlap("src/**/*.ts", "**/*.ts"), true);
    assert.equal(globsOverlap("src/a*.ts", "src/*b.ts"), true);
    assert.equal(globsOverlap("src/a*.ts", "src/b*.ts"), false);
    assert.equal(globsOverlap("**/*", "docs/readme.md"), true);
    assert.equal(globsOverlap(".\\src\\api\\**", "./src/api/index.ts"), true);
  });

  it("detects concurrent scope overlaps while ignoring ancestor-descendant pairs", () => {
    const nodes: DagTaskNode[] = [
      { id: "base", dependsOn: [], allowedPaths: ["src/api/**"] },
      // Ancestor-descendant with base -> serialized, NOT a concurrent conflict
      { id: "api-v1", dependsOn: ["base"], allowedPaths: ["src/api/**"] },
      // Concurrent with api-v1 and shares src/api/users.ts
      { id: "api-users", dependsOn: ["base"], allowedPaths: ["src/api/users.ts"] },
      // Disjoint branch
      { id: "docs", dependsOn: ["base"], allowedPaths: ["docs/**"] },
    ];

    const report = detectScopeOverlaps(nodes);
    assert.equal(report.hasConflicts, true);
    assert.equal(report.overlaps.length, 1);
    assert.equal(report.overlaps[0]!.taskA, "api-v1");
    assert.equal(report.overlaps[0]!.taskB, "api-users");
  });

  it("resolves overlaps via auto_serialize without disturbing disjoint parallel branches", () => {
    const plan = makePlan([
      { id: "init", dependsOn: [], allowedPaths: ["package.json"] },
      { id: "t1", dependsOn: ["init"], allowedPaths: ["src/api/**"] },
      { id: "t2", dependsOn: ["init"], allowedPaths: ["src/api/routes/*.ts"] },
      { id: "t3", dependsOn: ["init"], allowedPaths: ["src/ui/**"] },
    ]);

    const resolved = resolveScopeOverlaps(plan, "auto_serialize");
    assert.equal(resolved.addedEdges.length, 1);
    assert.deepEqual(resolved.addedEdges[0], { from: "t1", to: "t2" });

    const validation = validateDag(resolved.plan.nodes);
    assert.equal(validation.valid, true);

    const postCheck = detectScopeOverlaps(resolved.plan.nodes);
    assert.equal(postCheck.hasConflicts, false);

    // Original plan must remain unmutated, and disjoint branch t3 must stay parallel with t1.
    assert.deepEqual(plan.nodes[2]!.dependsOn, ["init"]);
    const t3 = resolved.plan.nodes.find((n) => n.id === "t3")!;
    assert.deepEqual(t3.dependsOn, ["init"]);
  });

  it("annotates shared_lock keys when policy is shared_lock", () => {
    const plan = makePlan([
      { id: "t1", dependsOn: [], allowedPaths: ["src/shared/**"] },
      { id: "t2", dependsOn: [], allowedPaths: ["src/shared/utils.ts"] },
      { id: "t3", dependsOn: [], allowedPaths: ["tests/**"] },
    ]);

    const resolved = resolveScopeOverlaps(plan, "shared_lock");
    assert.equal(resolved.addedEdges.length, 0);
    const t1 = resolved.plan.nodes.find((n) => n.id === "t1")!;
    const t2 = resolved.plan.nodes.find((n) => n.id === "t2")!;
    const t3 = resolved.plan.nodes.find((n) => n.id === "t3")!;
    assert.equal(t1.lockKeys?.length, 1);
    assert.deepEqual(t1.lockKeys, t2.lockKeys);
    assert.equal(t3.lockKeys, undefined);
  });
});

describe("Runtime ScopeLockManager (v0.8)", () => {
  it("enforces path mutex contention, allows disjoint concurrency, and persists atomically", (t) => {
    const homeDir = makeTempHome(t);
    const mgr = new ScopeLockManager(homeDir);
    const now = 1_000_000;

    const acq1 = mgr.acquireScopeLock({
      key: "lock-api",
      ownerRunId: "run-1",
      taskId: "task-api",
      paths: ["src/api/**"],
      ttlMs: 10_000,
      nowMs: now,
    });
    assert.equal(acq1.acquired, true);

    // Overlapping path held by another task/run is rejected with conflictOwner
    const blocked = mgr.acquireScopeLock({
      key: "lock-users",
      ownerRunId: "run-2",
      taskId: "task-users",
      paths: ["src/api/users.ts"],
      ttlMs: 10_000,
      nowMs: now + 100,
    });
    assert.equal(blocked.acquired, false);
    if (!blocked.acquired) {
      assert.equal(blocked.conflictOwner.ownerRunId, "run-1");
      assert.equal(blocked.conflictOwner.taskId, "task-api");
      assert.equal(blocked.conflictOwner.key, "lock-api");
    }

    // Disjoint path in another run succeeds concurrently
    const disjoint = mgr.acquireScopeLock({
      key: "lock-ui",
      ownerRunId: "run-2",
      taskId: "task-ui",
      paths: ["src/ui/**"],
      ttlMs: 10_000,
      nowMs: now + 100,
    });
    assert.equal(disjoint.acquired, true);

    // Verify file-backed persistence across fresh manager instance
    const mgr2 = new ScopeLockManager(homeDir);
    const active = mgr2.listActiveLocks(now + 200);
    assert.equal(active.length, 2);
    assert.ok(fs.existsSync(path.join(homeDir, "parallel-locks.json")));

    // Same key contention even without paths
    const sameKeyBlocked = mgr2.acquireScopeLock({
      key: "lock-ui",
      ownerRunId: "run-3",
      taskId: "task-other",
      ttlMs: 10_000,
      nowMs: now + 200,
    });
    assert.equal(sameKeyBlocked.acquired, false);

    // Release run-1 locks unblocks src/api/users.ts
    const rel = mgr2.releaseOwnerLocks({ ownerRunId: "run-1", nowMs: now + 200 });
    assert.equal(rel.releasedCount, 1);
    assert.deepEqual(rel.releasedKeys, ["lock-api"]);

    const retryUsers = mgr2.acquireScopeLock({
      key: "lock-users",
      ownerRunId: "run-2",
      taskId: "task-users",
      paths: ["src/api/users.ts"],
      ttlMs: 10_000,
      nowMs: now + 300,
    });
    assert.equal(retryUsers.acquired, true);

    // String shorthand releaseOwnerLocks using real wall-clock lease
    const liveAcq = mgr2.acquireScopeLock({
      key: "lock-live",
      ownerRunId: "run-live",
      taskId: "task-live",
      ttlMs: 60_000,
    });
    assert.equal(liveAcq.acquired, true);
    const liveRel = mgr2.releaseOwnerLocks("run-live");
    assert.equal(liveRel.releasedCount, 1);
    assert.deepEqual(liveRel.releasedKeys, ["lock-live"]);
  });

  it("renews leases and reaps expired TTL locks automatically", (t) => {
    const homeDir = makeTempHome(t);
    const mgr = new ScopeLockManager(homeDir);
    const t0 = 5_000_000;

    const acq = mgr.acquireScopeLock({
      key: "resource:build-host",
      ownerRunId: "run-a",
      taskId: "task-1",
      paths: ["apps/**"],
      ttlMs: 5_000,
      nowMs: t0,
    });
    assert.equal(acq.acquired, true);

    const renewed = mgr.renewScopeLock({
      key: "resource:build-host",
      ownerRunId: "run-a",
      taskId: "task-1",
      ttlMs: 8_000,
      nowMs: t0 + 3_000,
    });
    assert.equal(renewed.renewed, true);
    assert.equal(renewed.lock?.expiresAtMs, t0 + 11_000);

    // Still active at t0 + 10_999
    assert.equal(mgr.listActiveLocks(t0 + 10_999).length, 1);

    // Expired at t0 + 11_000 -> reaped on acquire by another run
    const takeover = mgr.acquireScopeLock({
      key: "resource:build-host",
      ownerRunId: "run-b",
      taskId: "task-2",
      paths: ["apps/**"],
      ttlMs: 5_000,
      nowMs: t0 + 11_000,
    });
    assert.equal(takeover.acquired, true);
    assert.equal(takeover.reapedCount, 1);

    // Release specific lock
    const rel = mgr.releaseScopeLock({
      key: "resource:build-host",
      ownerRunId: "run-b",
      taskId: "task-2",
      nowMs: t0 + 12_000,
    });
    assert.equal(rel.released, true);
    assert.equal(mgr.listActiveLocks(t0 + 12_000).length, 0);

    // Renewing non-existent/expired lock returns false
    const lateRenew = mgr.renewScopeLock({
      key: "resource:build-host",
      ownerRunId: "run-b",
      taskId: "task-2",
      nowMs: t0 + 12_000,
    });
    assert.equal(lateRenew.renewed, false);
  });
});
