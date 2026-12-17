import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { loadRunState, saveRunState, writeJsonAtomic } from "../src/engine/gate.js";
import { createFactoryKernel } from "../src/kernel/index.js";
import {
  AutonomousScheduler,
  readSchedulerLockHolder,
  resolveSchedulerLockPath,
} from "../src/runtime/scheduler.js";
import {
  DEFAULT_SILENT_TIMEOUT_MS,
  TaskWatchdog,
  WATCHDOG_SILENT_TIMEOUT_ENV,
  parseWatchdogSilentTimeoutMs,
  readRunHeartbeat,
  resolveWatchdogSilentTimeoutMs,
  writeRunHeartbeat,
  type WatchdogAlert,
} from "../src/runtime/watchdog.js";
import {
  readReconciliationReport,
  reconcileOnStartup,
  reconcileRun,
} from "../src/runtime/recovery.js";
import { recordSideEffect } from "../src/state/workspace-ledger.js";
import { appendTrace, readTrace } from "../src/trace/store.js";
import type { ProjectConfig, RunState } from "../src/types.js";

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(repoDir: string) {
  fs.mkdirSync(repoDir, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repoDir,
      windowsHide: true,
      encoding: "utf8",
    }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Factory Test");
  git("config", "user.email", "factory-test@example.com");
  fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n", "utf8");
  git("add", "README.md");
  git("commit", "-m", "initial commit");
  const headSha = git("rev-parse", "HEAD");
  return { git, headSha };
}

function setupFactoryFixture(
  rootDir: string,
  factoryName: string,
  opts?: {
    resources?: Record<string, { capabilities: string[]; enabled?: boolean }>;
    extraProviders?: Record<string, unknown>;
  }
) {
  const factoryDir = path.join(rootDir, factoryName);
  const repoDir = path.join(factoryDir, "repo");
  const specsDir = path.join(factoryDir, "specs");
  const projectsDir = path.join(factoryDir, "projects");
  const runsDir = path.join(factoryDir, "runs");
  const configPath = path.join(factoryDir, "factory.json");
  const scenarioPath = path.join(factoryDir, "scenario.json");

  fs.mkdirSync(specsDir, { recursive: true });
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  const { git, headSha } = initGitRepo(repoDir);

  fs.writeFileSync(
    scenarioPath,
    JSON.stringify({
      builds: {
        default: {
          operations: [{ action: "write", path: "src/out.txt", content: "generated" }],
        },
      },
    }),
    "utf8"
  );

  const factoryConfig = {
    apiVersion: "software-factory/v1",
    kind: "FactoryConfig",
    metadata: { name: factoryName },
    runtime: {
      runsDir: "./runs",
      worktreesDir: "./trees",
      silentExecMode: "node-hidden",
      ...(opts?.resources ? { resources: opts.resources } : {}),
    },
    defaults: {
      cleanupWorktreeOnPass: true,
      maxTotalMinutes: 25,
    },
    providers: {
      mock: { kind: "mock", scenarioPath },
      ...(opts?.extraProviders ?? {}),
    },
    roles: {
      planner: { primary: "mock" },
      builder: { primary: "mock" },
      reviewer: { primary: "mock" },
    },
  };
  fs.writeFileSync(configPath, JSON.stringify(factoryConfig, null, 2), "utf8");

  return {
    factoryDir,
    repoDir,
    specsDir,
    projectsDir,
    runsDir,
    configPath,
    scenarioPath,
    git,
    headSha,
  };
}

describe("v0.7-M2: Autonomous Scheduler, Task Watchdog & Startup Crash Recovery", () => {
  it("schedules waiting_inputs (dependencies & resources) across multiple enabled factories, enforces single-holder lock, and never bypasses paused_for_approval", async (t) => {
    const tmp = makeTempDir(t, "sf-m2-sched-");
    const homeDir = path.join(tmp, "sf-home");
    const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });

    const fa = setupFactoryFixture(tmp, "factory-alpha");
    const fb = setupFactoryFixture(tmp, "factory-beta", { resources: {} });
    const fc = setupFactoryFixture(tmp, "factory-disabled");

    kernel.factories.register({ id: "factory-alpha", configPath: fa.configPath, enabled: true });
    kernel.factories.register({ id: "factory-beta", configPath: fb.configPath, enabled: true });
    kernel.factories.register({ id: "factory-disabled", configPath: fc.configPath, enabled: false });

    // Factory Alpha: upstream -> downstream dependency wait + yellow paused_for_approval gate
    const upSpecPath = path.join(fa.specsDir, "step-one.json");
    const downSpecPath = path.join(fa.specsDir, "step-two.json");
    const yellowSpecPath = path.join(fa.specsDir, "yellow-approval.json");

    fs.writeFileSync(
      upSpecPath,
      JSON.stringify({
        apiVersion: "software-factory/v1",
        kind: "WorkOrder",
        metadata: { id: "step-one", requirementId: "req-1", title: "Step One", riskLevel: "green" },
        target: { repo: fa.repoDir, baseBranch: "main" },
        intent: { goal: "Step one", requirements: ["Produce step one"] },
        scope: { allowedPaths: ["src/**"] },
        gates: {},
      })
    );

    fs.writeFileSync(
      downSpecPath,
      JSON.stringify({
        apiVersion: "software-factory/v1",
        kind: "WorkOrder",
        metadata: { id: "step-two", requirementId: "req-1", title: "Step Two", riskLevel: "green" },
        executionNodes: [{ id: "dep-1", kind: "work_order", specId: "step-one" }],
        target: { repo: fa.repoDir, baseBranch: "main" },
        intent: { goal: "Step two", requirements: ["Consume step one"] },
        scope: { allowedPaths: ["src/**"] },
        gates: {},
      })
    );

    fs.writeFileSync(
      yellowSpecPath,
      JSON.stringify({
        apiVersion: "software-factory/v1",
        kind: "WorkOrder",
        metadata: { id: "yellow-approval", title: "Needs Human", riskLevel: "yellow" },
        target: { repo: fa.repoDir, baseBranch: "main" },
        intent: { goal: "Yellow work", requirements: ["Require approval"] },
        scope: { allowedPaths: ["src/**"] },
        gates: {},
      })
    );

    const waitingDep = await kernel.sessions.start({
      factoryId: "factory-alpha",
      specPath: downSpecPath,
    });
    assert.equal(waitingDep.status, "waiting_inputs");

    const pausedYellow = await kernel.sessions.start({
      factoryId: "factory-alpha",
      specPath: yellowSpecPath,
    });
    assert.equal(pausedYellow.status, "paused_for_approval");

    // Factory Beta: resource wait
    const resSpecPath = path.join(fb.specsDir, "gpu-task.json");
    fs.writeFileSync(
      resSpecPath,
      JSON.stringify({
        apiVersion: "software-factory/v1",
        kind: "WorkOrder",
        metadata: { id: "gpu-task", title: "GPU Task", riskLevel: "green" },
        executionNodes: [{ id: "gpu-res", kind: "resource", capabilities: ["gpu"] }],
        target: { repo: fb.repoDir, baseBranch: "main" },
        intent: { goal: "Run on gpu", requirements: ["Use gpu resource"] },
        scope: { allowedPaths: ["src/**"] },
        gates: {},
      })
    );

    const waitingRes = await kernel.sessions.start({
      factoryId: "factory-beta",
      specPath: resSpecPath,
    });
    assert.equal(waitingRes.status, "waiting_inputs");

    // Factory Beta: queued candidate + poolCheck / maxConcurrentRuns deferral
    const queuedSpecPath = path.join(fb.specsDir, "queued-green.json");
    fs.writeFileSync(
      queuedSpecPath,
      JSON.stringify({
        apiVersion: "software-factory/v1",
        kind: "WorkOrder",
        metadata: { id: "queued-green", title: "Queued", riskLevel: "green" },
        target: { repo: fb.repoDir, baseBranch: "main" },
        intent: { goal: "Queued work", requirements: ["Run when pool allows"] },
        scope: { allowedPaths: ["src/**"] },
        gates: {},
      })
    );

    let poolAvailable = false;
    let queuedDispatched = false;
    const scheduler = new AutonomousScheduler({
      kernel,
      intervalMs: 60_000,
      maxConcurrentRuns: 2,
      poolCheck: () => ({ available: poolAvailable, reason: poolAvailable ? undefined : "pool_busy" }),
      listQueuedCandidates: (fid) =>
        fid === "factory-beta" && !queuedDispatched
          ? [{ specPath: queuedSpecPath, specId: "queued-green", status: "ready" }]
          : [],
      onDispatch: (d) => {
        if (d.kind === "queued_spec" && d.outcome === "dispatched") {
          queuedDispatched = true;
        }
      },
    });

    // Single-holder lock check
    scheduler.start();
    const lockPath = resolveSchedulerLockPath(homeDir);
    assert.equal(fs.existsSync(lockPath), true);
    assert.equal(readSchedulerLockHolder(lockPath), process.pid);

    const competing = new AutonomousScheduler({ kernel });
    assert.throws(() => competing.start(), /Target already in use/);

    await scheduler.idle();
    // Disabled factory must never be in activeFactories
    const st0 = scheduler.getStatus();
    assert.equal(st0.running, true);
    assert.equal(st0.holderPid, process.pid);
    assert.deepEqual(st0.activeFactories, ["factory-alpha", "factory-beta"]);
    assert.ok(st0.deferredCount >= 1, "poolCheck=false should defer eligible items");

    // Complete upstream dependency in factory-alpha and enable GPU resource in factory-beta
    poolAvailable = true;
    const upResult = await kernel.sessions.start({
      factoryId: "factory-alpha",
      specPath: upSpecPath,
    });
    assert.equal(upResult.status, "passed");

    const fbCfg = JSON.parse(fs.readFileSync(fb.configPath, "utf8"));
    fbCfg.runtime.resources = { gpu1: { capabilities: ["gpu"], enabled: true } };
    fs.writeFileSync(fb.configPath, JSON.stringify(fbCfg, null, 2), "utf8");

    await scheduler.idle();
    const tickSummary = await scheduler.tickOnce();

    assert.ok(tickSummary.activeFactories.includes("factory-alpha"));
    assert.ok(tickSummary.activeFactories.includes("factory-beta"));
    assert.equal(tickSummary.activeFactories.includes("factory-disabled"), false);

    // Wait for any started queued/resumed sessions to settle
    const maxWait = Date.now() + 10_000;
    while (Date.now() < maxWait) {
      await scheduler.idle();
      const depState = await kernel.sessions.get(waitingDep.sessionId, "factory-alpha", {
        skipExtras: true,
      });
      const resState = await kernel.sessions.get(waitingRes.sessionId, "factory-beta", {
        skipExtras: true,
      });
      if (depState.state.status === "passed" && resState.state.status === "passed") break;
      await new Promise((r) => setTimeout(r, 30));
    }

    const depAfter = await kernel.sessions.get(waitingDep.sessionId, "factory-alpha", {
      skipExtras: true,
    });
    const resAfter = await kernel.sessions.get(waitingRes.sessionId, "factory-beta", {
      skipExtras: true,
    });
    assert.equal(depAfter.state.status, "passed");
    assert.equal(
      resAfter.state.status,
      "passed",
      `tickSummary=${JSON.stringify(tickSummary)} resError=${resAfter.state.error} resWait=${JSON.stringify(resAfter.state.wait)}`
    );
    assert.equal(queuedDispatched, true);

    // HARD INVARIANT: paused_for_approval must NEVER be auto-approved or resumed
    const yellowAfter = await kernel.sessions.get(pausedYellow.sessionId, "factory-alpha", {
      skipExtras: true,
    });
    assert.equal(yellowAfter.state.status, "paused_for_approval");
    assert.equal(yellowAfter.state.approved, false);

    await scheduler.stop();
    assert.equal(scheduler.getStatus().running, false);
    assert.equal(fs.existsSync(lockPath), false);

    // Stale lock with dead PID is cleanly reclaimed on start
    fs.writeFileSync(lockPath, `99999991-${randomUUID()}`, "utf8");
    competing.start();
    assert.equal(competing.getStatus().holderPid, process.pid);
    await competing.stop();
    assert.equal(fs.existsSync(lockPath), false);
  });

  it("watches active tasks via heartbeat, trace events, owner PID, stage timeout and peer probe without duplicate alerts", async (t) => {
    const tmp = makeTempDir(t, "sf-m2-watchdog-");
    const homeDir = path.join(tmp, "sf-home");
    const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
    const fa = setupFactoryFixture(tmp, "wd-factory", {
      extraProviders: {
        remoteBuilder: {
          kind: "aether-a2a",
          peer: "peer-1",
          agentId: "codex",
          remoteMode: "patch",
        },
      },
    });
    kernel.factories.register({ id: "wd-factory", configPath: fa.configPath });

    const nowMs = Date.now();
    const mkRun = (runId: string, patch?: Partial<RunState>) => {
      const runDir = path.join(fa.runsDir, runId);
      fs.mkdirSync(runDir, { recursive: true });
      const state: RunState = {
        apiVersion: "software-factory/v1",
        kind: "RunState",
        runId,
        factoryId: "wd-factory",
        specId: "spec-1",
        specPath: path.join(fa.specsDir, "spec-1.json"),
        configPath: fa.configPath,
        status: "running",
        currentStage: "build",
        approved: false,
        startedAt: new Date(nowMs - 600_000).toISOString(),
        updatedAt: new Date(nowMs - 300_000).toISOString(),
        targetRepo: fa.repoDir,
        baseBranch: "main",
        worktreeBranch: `factory/${runId}`,
        worktreePath: path.join(runDir, "worktree"),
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
        error: null,
        ...patch,
      };
      saveRunState(runDir, state);
      return runDir;
    };

    // 1. Healthy long-running task (live PID + fresh heartbeat)
    const healthyDir = mkRun("run-healthy");
    fs.writeFileSync(
      path.join(healthyDir, "trace-owner.json"),
      JSON.stringify({ pid: process.pid, nonce: randomUUID() })
    );
    const hb = writeRunHeartbeat(healthyDir, {
      updatedAt: new Date(nowMs - 5_000).toISOString(),
      stage: "build",
      nodeId: "build",
      pid: process.pid,
      bytesOut: 2048,
      lastEventSeq: 7,
    });
    assert.equal(readRunHeartbeat(healthyDir)?.bytesOut, 2048);
    assert.equal(hb.lastEventSeq, 7);

    // 2. Stalled task (live PID, old heartbeat > silentTimeoutMs)
    const stalledDir = mkRun("run-stalled");
    fs.writeFileSync(
      path.join(stalledDir, "trace-owner.json"),
      JSON.stringify({ pid: process.pid, nonce: randomUUID() })
    );
    writeRunHeartbeat(stalledDir, {
      updatedAt: new Date(nowMs - 200_000).toISOString(),
      stage: "build",
      nodeId: "build",
      pid: process.pid,
      bytesOut: 512,
      lastEventSeq: 3,
    });

    // 3. Dead owner task (dead PID while status === "running")
    const deadDir = mkRun("run-owner-dead");
    fs.writeFileSync(
      path.join(deadDir, "trace-owner.json"),
      JSON.stringify({ pid: 99999992, nonce: randomUUID() })
    );

    const escalations: WatchdogAlert[] = [];
    const watchdog = new TaskWatchdog({
      kernel,
      silentTimeoutMs: 120_000,
      now: () => new Date(nowMs),
      onEscalate: (alert) => {
        escalations.push(alert);
      },
    });

    const firstScan = await watchdog.scanOnce();
    assert.equal(firstScan.length, 3);
    const byId = new Map(firstScan.map((a) => [a.runId, a]));

    assert.equal(byId.get("run-healthy")?.status, "healthy");
    assert.equal(byId.get("run-healthy")?.ownerAlive, true);
    assert.equal(byId.get("run-stalled")?.status, "stalled");
    assert.equal(byId.get("run-stalled")?.ownerAlive, true);
    assert.equal(byId.get("run-owner-dead")?.status, "owner_dead");
    assert.equal(byId.get("run-owner-dead")?.ownerAlive, false);
    assert.equal(escalations.length, 2);

    // Second scan without state changes must NOT produce duplicate escalations
    await watchdog.scanOnce();
    assert.equal(escalations.length, 2, "duplicate alerts per run/stage must be suppressed");

    // Healthy via recent trace/events.jsonl event even without heartbeat.json
    const traceHealthyDir = mkRun("run-trace-healthy");
    fs.writeFileSync(
      path.join(traceHealthyDir, "trace-owner.json"),
      JSON.stringify({ pid: process.pid, nonce: randomUUID() })
    );
    appendTrace(traceHealthyDir, {
      kind: "run",
      type: "run.created",
      spanId: "run",
      status: "running",
      source: "engine",
      sourceEventId: "run:created",
      occurredAt: new Date(nowMs - 3_000).toISOString(),
    });
    const traceHealthyEval = await watchdog.evaluateRun({
      factoryId: "wd-factory",
      runDir: traceHealthyDir,
    });
    assert.equal(traceHealthyEval.status, "healthy");
    assert.ok(traceHealthyEval.lastTraceAt);

    // Stage timeout check
    const timeoutWatchdog = new TaskWatchdog({
      kernel,
      silentTimeoutMs: 120_000,
      stageTimeoutMs: 100_000,
      now: () => new Date(nowMs),
    });
    const timeoutEval = await timeoutWatchdog.evaluateRun({
      factoryId: "wd-factory",
      runDir: healthyDir,
    });
    assert.equal(timeoutEval.status, "timeout");

    // Remote unreachable probe check
    const remoteDir = mkRun("run-remote", {
      providersUsed: ["remoteBuilder"],
      nodes: [
        {
          nodeId: "build",
          stage: "build",
          kind: "agent",
          roleId: "builder",
          status: "running",
          assignedProvider: "remoteBuilder",
          attempts: [],
          startedAt: new Date(nowMs - 5_000).toISOString(),
        },
      ],
    });
    fs.writeFileSync(
      path.join(remoteDir, "trace-owner.json"),
      JSON.stringify({ pid: process.pid, nonce: randomUUID() })
    );
    writeRunHeartbeat(remoteDir, {
      updatedAt: new Date(nowMs - 2_000).toISOString(),
      stage: "build",
      nodeId: "build",
      pid: process.pid,
    });
    const remoteWatchdog = new TaskWatchdog({
      kernel,
      now: () => new Date(nowMs),
      probeRemotePeer: (ctx) =>
        ctx.providerKind === "aether-a2a"
          ? { reachable: false, reason: `Peer ${ctx.peer} offline` }
          : true,
    });
    const remoteEval = await remoteWatchdog.evaluateRun({
      factoryId: "wd-factory",
      runDir: remoteDir,
      config: JSON.parse(fs.readFileSync(fa.configPath, "utf8")),
    });
    assert.equal(remoteEval.status, "remote_unreachable");
    assert.match(remoteEval.reason, /Peer peer-1 offline/);
  });

  it("splits dead plan-stage clean runs into safe_auto_resume and dead build-stage dirty/side-effect runs into needs_reconciliation", async (t) => {
    const tmp = makeTempDir(t, "sf-m2-recovery-");
    const homeDir = path.join(tmp, "sf-home");
    const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
    const fa = setupFactoryFixture(tmp, "rec-factory");
    const recoveryConfig = JSON.parse(fs.readFileSync(fa.configPath, "utf8"));
    recoveryConfig.runtime.recoveryMode = "startup";
    fs.writeFileSync(fa.configPath, JSON.stringify(recoveryConfig));
    kernel.factories.register({ id: "rec-factory", configPath: fa.configPath });

    // Yellow work order so we also verify safe_auto_resume NEVER bypasses yellow approval gates!
    const yellowSpecPath = path.join(fa.specsDir, "recover-yellow.json");
    fs.writeFileSync(
      yellowSpecPath,
      JSON.stringify({
        apiVersion: "software-factory/v1",
        kind: "WorkOrder",
        metadata: { id: "recover-yellow", title: "Recover Yellow", riskLevel: "yellow" },
        target: { repo: fa.repoDir, baseBranch: "main" },
        intent: { goal: "Safe resume", requirements: ["Preserve yellow gate"] },
        scope: { allowedPaths: ["src/**"] },
        gates: {},
      })
    );

    const greenSpecPath = path.join(fa.specsDir, "dirty-build.json");
    fs.writeFileSync(
      greenSpecPath,
      JSON.stringify({
        apiVersion: "software-factory/v1",
        kind: "WorkOrder",
        metadata: { id: "dirty-build", title: "Dirty Build", riskLevel: "green" },
        target: { repo: fa.repoDir, baseBranch: "main" },
        intent: { goal: "Should reconcile", requirements: ["Must not auto-retry"] },
        scope: { allowedPaths: ["src/**"] },
        gates: {},
      })
    );

    // 1. Dead plan-stage clean run (no worktree, no mutating side effects, matching baseSha)
    const cleanRunId = "run-plan-clean";
    const cleanRunDir = path.join(fa.runsDir, cleanRunId);
    fs.mkdirSync(cleanRunDir, { recursive: true });
    const cleanState: RunState = {
      apiVersion: "software-factory/v1",
      kind: "RunState",
      runId: cleanRunId,
      factoryId: "rec-factory",
      specId: "recover-yellow",
      specPath: yellowSpecPath,
      configPath: fa.configPath,
      status: "running",
      currentStage: "plan",
      approved: false,
      startedAt: new Date(Date.now() - 60_000).toISOString(),
      updatedAt: new Date(Date.now() - 30_000).toISOString(),
      targetRepo: fa.repoDir,
      baseBranch: "main",
      baseSha: fa.headSha,
      worktreeBranch: `factory/${cleanRunId}`,
      worktreePath: path.join(cleanRunDir, "worktree"),
      worktreeCreated: false,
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
    saveRunState(cleanRunDir, cleanState);
    fs.writeFileSync(
      path.join(cleanRunDir, "trace-owner.json"),
      JSON.stringify({ pid: 99999993, nonce: randomUUID() })
    );
    appendTrace(cleanRunDir, {
      kind: "run",
      type: "run.created",
      spanId: "run",
      status: "running",
      source: "engine",
      sourceEventId: "run:created",
    });

    // 2. Dead build-stage dirty run with real git worktree + uncommitted file + mutating side-effects.json
    const dirtyRunId = "run-build-dirty";
    const dirtyRunDir = path.join(fa.runsDir, dirtyRunId);
    const dirtyWorktree = path.join(dirtyRunDir, "worktree");
    fs.mkdirSync(dirtyRunDir, { recursive: true });
    fa.git("worktree", "add", "-b", `factory/${dirtyRunId}`, dirtyWorktree, fa.headSha);
    fs.mkdirSync(path.join(dirtyWorktree, "src"), { recursive: true });
    fs.writeFileSync(path.join(dirtyWorktree, "src", "partial.ts"), "export const partial = true;\n", "utf8");

    const dirtyState: RunState = {
      apiVersion: "software-factory/v1",
      kind: "RunState",
      runId: dirtyRunId,
      factoryId: "rec-factory",
      specId: "dirty-build",
      specPath: greenSpecPath,
      configPath: fa.configPath,
      status: "running",
      currentStage: "build",
      approved: false,
      startedAt: new Date(Date.now() - 60_000).toISOString(),
      updatedAt: new Date(Date.now() - 20_000).toISOString(),
      targetRepo: fa.repoDir,
      baseBranch: "main",
      baseSha: fa.headSha,
      worktreeBranch: `factory/${dirtyRunId}`,
      worktreePath: dirtyWorktree,
      worktreeCreated: true,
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
      error: null,
    };
    saveRunState(dirtyRunDir, dirtyState);
    recordSideEffect(fa.factoryDir, dirtyRunDir, {
      factoryId: "rec-factory",
      runId: dirtyRunId,
      roleId: "builder",
      nodeId: "build",
      kind: "git_worktree",
      path: dirtyWorktree,
      summary: "Created build worktree",
    });
    fs.writeFileSync(
      path.join(dirtyRunDir, "trace-owner.json"),
      JSON.stringify({ pid: 99999994, nonce: randomUUID() })
    );

    appendTrace(dirtyRunDir, { kind: "run", type: "run.created", spanId: "run", status: "running",
      source: "engine", sourceEventId: "run:created" });
    // 3. Dead run whose owner is actually ALIVE must be skipped
    const liveRunId = "run-live-owner";
    const liveRunDir = path.join(fa.runsDir, liveRunId);
    fs.mkdirSync(liveRunDir, { recursive: true });
    saveRunState(liveRunDir, {
      ...cleanState,
      runId: liveRunId,
      worktreeBranch: `factory/${liveRunId}`,
      worktreePath: path.join(liveRunDir, "worktree"),
    });
    fs.writeFileSync(
      path.join(liveRunDir, "trace-owner.json"),
      JSON.stringify({ pid: process.pid, nonce: randomUUID() })
    );

    const summary = await reconcileOnStartup(kernel);
    assert.deepEqual(summary.scannedFactories, ["rec-factory"]);
    assert.equal(summary.safeAutoResume.length, 1);
    assert.equal(summary.safeAutoResume[0]?.runId, cleanRunId);
    assert.equal(summary.needsReconciliation.length, 1);
    assert.equal(summary.needsReconciliation[0]?.runId, dirtyRunId);
    assert.equal(summary.skippedLive.length, 1);
    assert.equal(summary.skippedLive[0]?.runId, liveRunId);

    // Verify safe_auto_resume state, wait marker, trace event, and scheduler integration
    const recoveredClean = loadRunState(cleanRunDir);
    assert.equal(recoveredClean.status, "waiting_inputs");
    assert.equal(recoveredClean.approved, false);
    assert.equal(recoveredClean.wait?.reason, "resources");
    assert.deepEqual(recoveredClean.wait?.gaps, [{ owner: "host", inputs: ["startup_recovery"] }]);
    const cleanTrace = readTrace(cleanRunDir);
    assert.ok(cleanTrace.events.some((e) => e.type === "wait.started" && e.reason === "resources"));

    // Verify needs_reconciliation report & state
    const recoveredDirty = loadRunState(dirtyRunDir);
    assert.equal(recoveredDirty.status, "failed_error");
    assert.match(recoveredDirty.error ?? "", /^needs_reconciliation:/);
    const report = readReconciliationReport(dirtyRunDir);
    assert.ok(report);
    assert.equal(report.runId, dirtyRunId);
    assert.equal(report.factoryId, "rec-factory");
    assert.equal(report.classification, "needs_reconciliation");
    assert.equal(report.lastStage, "build");
    assert.equal(report.sideEffectsCount, 1);
    assert.deepEqual(report.dirtyFiles, ["src/partial.ts"]);
    assert.deepEqual(report.suggestedActions, ["replan", "discard_and_retry", "manual_takeover"]);

    // Verify AutonomousScheduler safely resumes cleanRunId up to yellow gate (NEVER bypassing approval!)
    // and NEVER touches dirtyRunId!
    const scheduler = new AutonomousScheduler({ kernel });
    const tick = await scheduler.tickOnce();
    assert.equal(tick.dispatched.some((d) => d.runId === cleanRunId && d.outcome === "dispatched"), true);
    assert.equal(tick.dispatched.some((d) => d.runId === dirtyRunId), false);

    const postResumeClean = loadRunState(cleanRunDir);
    assert.equal(postResumeClean.status, "paused_for_approval", "yellow approval gate must still hold");
    assert.equal(postResumeClean.approved, false);

    const postTickDirty = loadRunState(dirtyRunDir);
    assert.equal(postTickDirty.status, "failed_error");

    // Verify baseSha mismatch forces needs_reconciliation even in plan stage
    const staleBaseRunId = "run-plan-stale-base";
    const staleBaseDir = path.join(fa.runsDir, staleBaseRunId);
    fs.mkdirSync(staleBaseDir, { recursive: true });
    saveRunState(staleBaseDir, {
      ...cleanState,
      runId: staleBaseRunId,
      baseSha: "0000000000000000000000000000000000000000",
      worktreeBranch: `factory/${staleBaseRunId}`,
      worktreePath: path.join(staleBaseDir, "worktree"),
    });
    const staleRes = await reconcileRun({ runDir: staleBaseDir, factoryId: "rec-factory" });
    assert.equal(staleRes.classification, "needs_reconciliation");
    assert.match(staleRes.reason, /Base branch HEAD changed/i);

    // Verify in-flight remote aether-a2a node forces needs_reconciliation even in plan stage
    const a2aCfgPath = path.join(fa.factoryDir, "factory-a2a.json");
    const a2aCfg = JSON.parse(fs.readFileSync(fa.configPath, "utf8"));
    a2aCfg.providers.remotePlanner = {
      kind: "aether-a2a",
      peer: "peer-remote",
      agentId: "claude",
      remoteMode: "patch",
    };
    fs.writeFileSync(a2aCfgPath, JSON.stringify(a2aCfg, null, 2), "utf8");
    const a2aRunId = "run-plan-a2a-inflight";
    const a2aDir = path.join(fa.runsDir, a2aRunId);
    fs.mkdirSync(a2aDir, { recursive: true });
    saveRunState(a2aDir, {
      ...cleanState,
      runId: a2aRunId,
      configPath: a2aCfgPath,
      worktreeBranch: `factory/${a2aRunId}`,
      worktreePath: path.join(a2aDir, "worktree"),
      nodes: [
        {
          nodeId: "plan",
          stage: "plan",
          kind: "agent",
          roleId: "planner",
          status: "running",
          assignedProvider: "remotePlanner",
          attempts: [],
        },
      ],
    });
    const a2aRes = await reconcileRun({ runDir: a2aDir, factoryId: "rec-factory" });
    assert.equal(a2aRes.classification, "needs_reconciliation");
    assert.match(a2aRes.reason, /in-flight remote A2A/i);

    // An interrupted verification must never restart a builder, even with an empty worktree.
    const verifyCleanRunId = "run-verify-clean";
    const verifyCleanDir = path.join(fa.runsDir, verifyCleanRunId);
    fs.mkdirSync(verifyCleanDir, { recursive: true });
    saveRunState(verifyCleanDir, {
      ...cleanState,
      runId: verifyCleanRunId,
      currentStage: "verify",
      worktreeBranch: `factory/${verifyCleanRunId}`,
      worktreePath: path.join(verifyCleanDir, "worktree"),
    });
    const verifyRes = await reconcileRun({ runDir: verifyCleanDir, factoryId: "rec-factory" });
    assert.equal(verifyRes.classification, "needs_reconciliation");
    assert(verifyRes.holds.includes("owner_missing"));
    assert.equal(verifyRes.canApply, false);
    assert.equal(loadRunState(verifyCleanDir).status, "running");

    // Verify external_inputs + project.upserted event triggers autonomous scheduler resume
    const extSpecPath = path.join(fa.specsDir, "ext-input-spec.json");
    const project: ProjectConfig = {
      apiVersion: "software-factory/v1",
      kind: "ProjectConfig",
      metadata: { id: "ext-proj", name: "External Project" },
      target: { repo: fa.repoDir, baseBranch: "main" },
      externalInputs: { dataset: { owner: "data-team" } },
    };
    kernel.projects.upsert({ id: "ext-proj", repo: fa.repoDir, config: project }, "rec-factory");
    fs.writeFileSync(
      extSpecPath,
      JSON.stringify({
        apiVersion: "software-factory/v1",
        kind: "WorkOrder",
        project: "ext-proj",
        metadata: { id: "ext-input-spec", title: "External Input Spec", riskLevel: "green" },
        target: { repo: fa.repoDir, baseBranch: "main" },
        intent: { goal: "Wait on dataset", requirements: ["Use dataset"] },
        scope: { allowedPaths: ["src/**"] },
        gates: {
          deterministic: [{ name: "check-ds", command: "node --version", inputs: ["dataset"] }],
        },
      })
    );
    const extWait = await kernel.sessions.start({ factoryId: "rec-factory", specPath: extSpecPath });
    assert.equal(extWait.status, "waiting_inputs");
    assert.equal(extWait.receipt?.wait?.reason, "external_inputs");

    const full = await scheduler.tickOnce();
    assert.equal(full.heldCount, 3);
    assert.equal(full.activeCount, 1);
    assert.equal(full.runningCount, 4);
    assert(full.deferred.some(r => r.runId === extWait.sessionId));
    const extScheduler = new AutonomousScheduler({ kernel, intervalMs: 60_000, maxConcurrentRuns: 5 });
    extScheduler.start();
    try {
      await extScheduler.idle();
      kernel.projects.upsert(
        {
          id: "ext-proj",
          repo: fa.repoDir,
          config: { ...project, externalInputs: { dataset: { owner: "data-team", version: "v1" } } },
        },
        "rec-factory"
      );
      await extScheduler.idle();
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const cur = await kernel.sessions.get(extWait.sessionId, "rec-factory", { skipExtras: true });
        if (cur.state.status === "passed") break;
        await new Promise((r) => setTimeout(r, 30));
      }
      const extAfter = await kernel.sessions.get(extWait.sessionId, "rec-factory", { skipExtras: true });
      assert.equal(extAfter.state.status, "passed");
    } finally {
      await extScheduler.stop();
    }

    // Clean up git worktree created for dirtyRunId before temp dir removal
    fa.git("worktree", "remove", "--force", dirtyWorktree);
  });

  it("resolves watchdog silent timeout default (300s), env var, and strict bounds", () => {
    assert.equal(DEFAULT_SILENT_TIMEOUT_MS, 300_000);
    assert.equal(resolveWatchdogSilentTimeoutMs(undefined, {}), 300_000);
    assert.equal(
      resolveWatchdogSilentTimeoutMs(undefined, { [WATCHDOG_SILENT_TIMEOUT_ENV]: "180000" }),
      180_000
    );
    assert.equal(
      resolveWatchdogSilentTimeoutMs(45_000, { [WATCHDOG_SILENT_TIMEOUT_ENV]: "180000" }),
      45_000
    );
    assert.equal(parseWatchdogSilentTimeoutMs("300000", "--watchdog-silent-timeout-ms"), 300_000);
    for (const bad of ["", "0", "999", "-100", "1.5", "abc", "86400001"]) {
      assert.throws(() => parseWatchdogSilentTimeoutMs(bad, "--watchdog-silent-timeout-ms"));
    }
    assert.throws(() => resolveWatchdogSilentTimeoutMs(0, {}));
    assert.throws(() =>
      resolveWatchdogSilentTimeoutMs(undefined, { [WATCHDOG_SILENT_TIMEOUT_ENV]: "500" })
    );
  });
});
