import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { execSilent } from "../src/exec/silent-exec.js";
import { loadRunState, saveRunState } from "../src/engine/gate.js";
import {
  createFactoryKernel,
  findPackageRoot,
  providerModelKey,
  readRunHeartbeat,
  readSchedulerLockHolder,
  resolveSchedulerLockPath,
  writeRunHeartbeat,
  type RolePersistentState,
  type RunState,
} from "../src/kernel/index.js";
import { handleMcpJsonRpc } from "../src/mcp/handler.js";
import { startFactoryServer } from "../src/server/index.js";
import { appendTrace } from "../src/trace/store.js";
import { recordSideEffect } from "../src/state/workspace-ledger.js";

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function initGitRepo(repoDir: string): Promise<{ headSha: string }> {
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "app.txt"), "initial\n", "utf8");
  await execSilent({ command: "git", args: ["init", "-b", "main"], cwd: repoDir, mode: "node-hidden" });
  await execSilent({ command: "git", args: ["config", "user.name", "Test"], cwd: repoDir, mode: "node-hidden" });
  await execSilent({ command: "git", args: ["config", "user.email", "test@local"], cwd: repoDir, mode: "node-hidden" });
  await execSilent({ command: "git", args: ["add", "-A"], cwd: repoDir, mode: "node-hidden" });
  await execSilent({ command: "git", args: ["commit", "-m", "init"], cwd: repoDir, mode: "node-hidden" });
  const rev = await execSilent({ command: "git", args: ["rev-parse", "HEAD"], cwd: repoDir, mode: "node-hidden" });
  return { headSha: rev.stdout.trim() };
}

function writeTestWorkOrder(
  specPath: string,
  opts: { id: string; repoDir: string; riskLevel?: "green" | "yellow" | "red"; requirementId?: string }
) {
  fs.mkdirSync(path.dirname(specPath), { recursive: true });
  fs.writeFileSync(
    specPath,
    JSON.stringify(
      {
        apiVersion: "software-factory/v1",
        kind: "WorkOrder",
        metadata: {
          id: opts.id,
          title: `WorkOrder ${opts.id}`,
          riskLevel: opts.riskLevel ?? "green",
          ...(opts.requirementId ? { requirementId: opts.requirementId } : {}),
        },
        target: {
          repo: opts.repoDir,
          baseBranch: "main",
        },
        intent: {
          goal: `Execute ${opts.id}`,
          requirements: [`Complete ${opts.id}`],
        },
        scope: {
          allowedPaths: ["src/**"],
        },
        gates: {
          review: { enabled: true, requireApprove: true },
        },
      },
      null,
      2
    ),
    "utf8"
  );
}

describe("v0.7-M2: Runtime Wiring & Integration (Orchestrator, Kernel, Server, CLI, MCP)", () => {
  it("wires GlobalPoolRuntime breaker, capacity lease, role cooldown sync, and live heartbeats into orchestrator", async (t) => {
    const tmp = makeTempDir(t, "sf-m2-orch-wire-");
    const homeDir = path.join(tmp, "sf-home");
    const repoDir = path.join(tmp, "repo");
    await initGitRepo(repoDir);

    let primaryPlannerCalls = 0;
    let primaryHealthy = false;

    const fakeServer = http.createServer((req, res) => {
      if (req.url?.includes("/chat/completions")) {
        let body = "";
        req.on("data", (c) => {
          body += c.toString("utf8");
        });
        req.on("end", () => {
          primaryPlannerCalls += 1;
          if (!primaryHealthy) {
            res.writeHead(429, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { message: "rate limited" } }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      summary: "Recovered primary plan",
                      steps: ["Write src/out.txt"],
                      plannedFiles: ["src/out.txt"],
                      risks: [],
                    }),
                  },
                },
              ],
            })
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => fakeServer.listen(0, "127.0.0.1", () => resolve()));
    t.after(() => fakeServer.close());
    const addr = fakeServer.address() as { port: number };

    const factoryDir = path.join(tmp, "factory");
    const specsDir = path.join(factoryDir, "specs");
    fs.mkdirSync(specsDir, { recursive: true });
    const scenarioPath = path.join(factoryDir, "scenario.json");
    fs.writeFileSync(
      scenarioPath,
      JSON.stringify({
        plan: {
          summary: "Fallback mock plan",
          steps: ["Write src/out.txt"],
          plannedFiles: ["src/out.txt"],
          risks: [],
        },
        builds: {
          default: {
            summary: "Built output",
            operations: [{ action: "write", path: "src/out.txt", content: "ok\n" }],
          },
        },
        review: { approved: true, summary: "LGTM", blockers: [], suggestions: [] },
      }),
      "utf8"
    );

    const configPath = path.join(factoryDir, "factory.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          apiVersion: "software-factory/v1",
          kind: "FactoryConfig",
          metadata: { name: "orch-wire-factory" },
          runtime: {
            runsDir: "./runs",
            silentExecMode: "node-hidden",
            commitMode: "commit",
          },
          defaults: {
            cleanupWorktreeOnPass: true,
            maxTotalMinutes: 5,
          },
          providers: {
            "primary-llm": {
              kind: "openai-compatible",
              baseUrl: `http://127.0.0.1:${addr.port}/v1`,
              model: "test-model-a",
              timeoutSec: 5,
            },
            "fallback-mock": {
              kind: "mock",
              scenarioPath,
            },
          },
          roles: {
            planner: {
              primary: { provider: "primary-llm", model: "test-model-a" },
              fallback: ["fallback-mock"],
            },
            builder: { primary: "fallback-mock" },
            reviewer: { primary: "fallback-mock" },
          },
        },
        null,
        2
      ),
      "utf8"
    );

    const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
    kernel.factories.register({ id: "orch-wire-factory", configPath });

    const specPath = path.join(specsDir, "wire-spec.json");
    writeTestWorkOrder(specPath, { id: "wire-spec", repoDir, riskLevel: "green" });

    // Trip the primary-llm::test-model-a circuit breaker (default failure threshold = 3)
    for (let i = 0; i < 3; i++) {
      const res = await kernel.sessions.start({
        factoryId: "orch-wire-factory",
        specPath,
        wait: true,
      });
      assert.equal(res.status, "passed");
    }
    assert.equal(primaryPlannerCalls, 3);

    const primaryKey = providerModelKey("primary-llm", "test-model-a");
    const snapTripped = kernel.pool.status();
    assert.equal(snapTripped.circuits[primaryKey]?.state, "open");
    assert.ok(snapTripped.circuits[primaryKey]?.cooldownUntil);
    assert.equal(snapTripped.summary.activeLeaseCount, 0);

    // Role state.json reflects active cooldownUntil
    const roleStatePath = path.join(factoryDir, "roles", "planner", "state.json");
    assert.equal(fs.existsSync(roleStatePath), true);
    const roleStateTripped = JSON.parse(fs.readFileSync(roleStatePath, "utf8")) as RolePersistentState;
    assert.equal(
      roleStateTripped.providerMetrics[primaryKey]?.cooldownUntil,
      snapTripped.circuits[primaryKey]?.cooldownUntil
    );

    // 4th run MUST skip primary-llm without calling HTTP server, and still emit live heartbeat
    const skippedRun = await kernel.sessions.start({
      factoryId: "orch-wire-factory",
      specPath,
      wait: true,
    });
    assert.equal(skippedRun.status, "passed");
    assert.equal(primaryPlannerCalls, 3, "open circuit breaker must skip primary target before invoking adapter");
    assert.equal(kernel.pool.status().summary.activeLeaseCount, 0);

    const runDir = path.join(factoryDir, "runs", skippedRun.sessionId);
    const hb = readRunHeartbeat(runDir);
    assert.ok(hb, "orchestrator must write heartbeat.json during stages");
    assert.equal(hb.stage, "gate");
    assert.equal(hb.nodeId, "gate");
    assert.equal(hb.pid, process.pid);
    assert.ok(hb.bytesOut > 0);

    // Capacity lease saturation: fill primaryKey concurrency (default=4) -> orchestrator falls back cleanly
    primaryHealthy = true;
    kernel.pool.reset(primaryKey);
    const heldLeases: string[] = [];
    for (let i = 0; i < 4; i++) {
      const l = kernel.pool.acquireLease({
        key: primaryKey,
        factoryId: "other-factory",
        runId: `busy-${i}`,
      });
      assert.equal(l.acquired, true);
      if (l.acquired) heldLeases.push(l.lease.leaseId);
    }

    const capacityFallbackRun = await kernel.sessions.start({
      factoryId: "orch-wire-factory",
      specPath,
      wait: true,
    });
    assert.equal(capacityFallbackRun.status, "passed");
    assert.equal(primaryPlannerCalls, 3, "capacity-saturated target must skip cleanly to fallback");

    for (const lid of heldLeases) {
      kernel.pool.releaseLease(lid);
    }

    // Now primaryKey has capacity and is healthy -> succeeds and clears cooldownUntil in role state
    const recoveredRun = await kernel.sessions.start({
      factoryId: "orch-wire-factory",
      specPath,
      wait: true,
    });
    assert.equal(recoveredRun.status, "passed");
    assert.equal(primaryPlannerCalls, 4);
    assert.equal(kernel.pool.status().circuits[primaryKey]?.state, "closed");
    const roleStateRecovered = JSON.parse(fs.readFileSync(roleStatePath, "utf8")) as RolePersistentState;
    assert.equal(roleStateRecovered.providerMetrics[primaryKey]?.cooldownUntil, null);
  });

  it("runs startup recovery, AutonomousScheduler, TaskWatchdog, QuietNotifier, and HTTP/CLI/MCP parity on server", async (t) => {
    const tmp = makeTempDir(t, "sf-m2-server-wire-");
    const homeDir = path.join(tmp, "sf-home");
    const repoDir = path.join(tmp, "repo");
    const { headSha } = await initGitRepo(repoDir);

    const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
    const factory = kernel.factories.create({
      id: "auto-factory",
      preset: "minimal",
      transportMode: "local-only",
      setDefault: true,
    });

    const scenarioPath = path.join(factory.rootDir, "mock-scenario.json");
    fs.writeFileSync(
      scenarioPath,
      JSON.stringify({
        plan: {
          summary: "Mock plan",
          steps: ["Update src/feature.txt"],
          plannedFiles: ["src/feature.txt"],
          risks: [],
        },
        builds: {
          default: {
            summary: "Implemented feature",
            operations: [{ action: "write", path: "src/feature.txt", content: "done\n" }],
          },
        },
        review: { approved: true, summary: "Approved", blockers: [], suggestions: [] },
      }),
      "utf8"
    );
    // Point minimal preset's mock provider to our deterministic scenarioPath
    const cfgRaw = fs.readFileSync(factory.configPath, "utf8");
    fs.writeFileSync(
      factory.configPath,
      cfgRaw.replace(/runtime:\r?\n/, "runtime:\n  recoveryMode: startup\n").replace(/kind:\s*mock/, `kind: mock\n    scenarioPath: ${scenarioPath.replace(/\\/g, "/")}`),
      "utf8"
    );

    kernel.projects.upsert(
      {
        id: "demo-app",
        repo: repoDir,
        baseBranch: "main",
        riskLevel: "green",
        allowedPaths: ["src/**", "tests/**"],
      },
      factory.id
    );
    kernel.requirements.save(
      {
        projectId: "demo-app",
        requirementId: "req-green-auto",
        title: "Auto Green Feature",
        acceptance: ["Create src/feature.txt cleanly"],
      },
      factory.id
    );

    // Prepare 1 crashed clean plan-stage yellow run (must safe_auto_resume -> pause at approval, NEVER bypass!)
    const yellowSpecPath = path.join(factory.specsDir, "crashed-yellow.json");
    writeTestWorkOrder(yellowSpecPath, { id: "crashed-yellow", repoDir, riskLevel: "yellow" });
    const cleanRunId = "run-crashed-clean";
    const cleanRunDir = path.join(factory.runsDir, cleanRunId);
    fs.mkdirSync(cleanRunDir, { recursive: true });
    const cleanState: RunState = {
      apiVersion: "software-factory/v1",
      kind: "RunState",
      runId: cleanRunId,
      factoryId: factory.id,
      projectId: "demo-app",
      pipelineId: "feature-dev",
      specId: "crashed-yellow",
      specPath: yellowSpecPath,
      configPath: factory.configPath,
      status: "running",
      currentStage: "plan",
      approved: false,
      startedAt: new Date(Date.now() - 30_000).toISOString(),
      updatedAt: new Date(Date.now() - 10_000).toISOString(),
      targetRepo: repoDir,
      baseBranch: "main",
      baseSha: headSha,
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

    // Prepare 1 crashed dirty build-stage run (must become needs_reconciliation and NEVER auto-retry)
    const dirtySpecPath = path.join(factory.specsDir, "crashed-dirty.json");
    writeTestWorkOrder(dirtySpecPath, { id: "crashed-dirty", repoDir, riskLevel: "green" });
    const dirtyRunId = "run-crashed-dirty";
    const dirtyRunDir = path.join(factory.runsDir, dirtyRunId);
    const dirtyWorktree = path.join(dirtyRunDir, "worktree");
    fs.mkdirSync(dirtyRunDir, { recursive: true });
    await execSilent({
      command: "git",
      args: ["worktree", "add", "-b", `factory/${dirtyRunId}`, dirtyWorktree, headSha],
      cwd: repoDir,
      mode: "node-hidden",
    });
    fs.mkdirSync(path.join(dirtyWorktree, "src"), { recursive: true });
    fs.writeFileSync(path.join(dirtyWorktree, "src", "dirty.txt"), "partial\n", "utf8");
    saveRunState(dirtyRunDir, {
      ...cleanState,
      runId: dirtyRunId,
      specId: "crashed-dirty",
      specPath: dirtySpecPath,
      currentStage: "build",
      worktreeBranch: `factory/${dirtyRunId}`,
      worktreePath: dirtyWorktree,
      worktreeCreated: true,
    });
    recordSideEffect(factory.rootDir, dirtyRunDir, {
      factoryId: factory.id,
      runId: dirtyRunId,
      nodeId: "build",
      kind: "code_diff",
      path: dirtyWorktree,
      summary: "Partial build edit",
    });

    for (const [dir, specPath] of [[cleanRunDir, yellowSpecPath], [dirtyRunDir, dirtySpecPath]] as const) {
      const spec = JSON.parse(fs.readFileSync(specPath, "utf8"));
      fs.writeFileSync(specPath, JSON.stringify({ ...spec, project: "demo-app" }));
      fs.writeFileSync(path.join(dir, "trace-owner.json"), JSON.stringify({ pid: 99999991, nonce: randomUUID() }));
      appendTrace(dir, { kind: "run", type: "run.created", spanId: "run", status: "running",
        source: "engine", sourceEventId: "run:created" });
    }
    const beforeStart = await kernel.recovery.reconcileRun(cleanRunId, factory.id);
    assert.equal(beforeStart.mode, "startup");
    assert.equal(beforeStart.canApply, true, beforeStart.reason);
    assert.equal(beforeStart.proposedStatus, "waiting_inputs", beforeStart.reason);
    assert.equal(loadRunState(cleanRunDir).status, "running");

    const server = await startFactoryServer({
      kernel,
      host: "127.0.0.1",
      port: 0,
      writeDescriptor: false,
      enableAutonomy: true,
      schedulerIntervalMs: 120,
      watchdogIntervalMs: 120,
      watchdogSilentTimeoutMs: 100,
    });

    let closed = false;
    t.after(async () => {
      if (!closed) await server.close();
    });

    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      "Content-Type": "application/json",
    };

    // 1. Verify startup reconcileOnStartup + AutonomousScheduler resumed cleanRunId up to paused_for_approval
    //    and classified dirtyRunId as needs_reconciliation
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const cleanAfter = loadRunState(cleanRunDir);
      if (cleanAfter.status === "paused_for_approval") break;
      await new Promise((r) => setTimeout(r, 40));
    }
    const cleanAfter = loadRunState(cleanRunDir);
    assert.equal(cleanAfter.status, "paused_for_approval", "yellow gate must NEVER be bypassed");
    assert.equal(cleanAfter.approved, false);

    const dirtyAfter = loadRunState(dirtyRunDir);
    assert.equal(dirtyAfter.status, "failed_error");
    assert.match(dirtyAfter.error ?? "", /^needs_reconciliation:/);

    // 2. HTTP Decompose green requirement -> auto-enqueues -> AutonomousScheduler picks it up -> passes!
    const decompResp = await fetch(
      `${server.url}/api/v1/factories/${factory.id}/delivery/requirements/req-green-auto/decompose`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          projectId: "demo-app",
          riskLevel: "green",
        }),
      }
    );
    assert.equal(decompResp.status, 200);
    const decompBody = (await decompResp.json()) as {
      autoEnqueued: boolean;
      specs: Array<{ specId: string; status: string }>;
    };
    assert.equal(decompBody.autoEnqueued, true);
    assert.equal(decompBody.specs[0]?.status, "enqueued");
    const decomposedSpecId = decompBody.specs[0]!.specId;

    const passDeadline = Date.now() + 12_000;
    let passedSessionId = "";
    while (Date.now() < passDeadline) {
      const sessions = kernel.sessions.list({ factoryId: factory.id });
      const found = sessions.find((s) => s.specId === decomposedSpecId && s.status === "passed");
      if (found) {
        passedSessionId = found.sessionId;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(passedSessionId, "AutonomousScheduler must pick up and complete queued green WorkOrder");

    // 3. Watchdog escalation -> ExceptionCenter + QuietNotifier
    const stalledRunId = "run-stalled-wd";
    const stalledRunDir = path.join(factory.runsDir, stalledRunId);
    fs.mkdirSync(stalledRunDir, { recursive: true });
    saveRunState(stalledRunDir, {
      ...cleanState,
      runId: stalledRunId,
      specId: "crashed-dirty",
      specPath: dirtySpecPath,
      status: "running",
      currentStage: "build",
      startedAt: new Date(Date.now() - 60_000).toISOString(),
      updatedAt: new Date(Date.now() - 60_000).toISOString(),
    });
    fs.writeFileSync(
      path.join(stalledRunDir, "trace-owner.json"),
      JSON.stringify({ pid: process.pid, nonce: randomUUID() })
    );
    writeRunHeartbeat(stalledRunDir, {
      updatedAt: new Date(Date.now() - 60_000).toISOString(),
      stage: "build",
      nodeId: "build",
      pid: process.pid,
    });

    const wdDeadline = Date.now() + 5_000;
    let wdAlertSeen = false;
    while (Date.now() < wdDeadline) {
      const excResp = await fetch(`${server.url}/api/v1/exceptions?category=watchdog_stall`);
      const excData = (await excResp.json()) as { exceptions: Array<{ runId?: string }> };
      if (excData.exceptions.some((e) => e.runId === stalledRunId)) {
        wdAlertSeen = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(wdAlertSeen, true, "TaskWatchdog escalation must surface in ExceptionCenter");

    // 4. Pool breaker trip + HTTP endpoints (/pool/runtime, /pool/breakers/:key/reset) + Exception resolve
    const breakerKey = providerModelKey("mock", "test-model");
    for (let i = 0; i < 3; i++) {
      kernel.pool.recordFailure(breakerKey, "simulated outage");
    }
    const poolResp = await fetch(`${server.url}/api/v1/pool/runtime`);
    assert.equal(poolResp.status, 200);
    const poolJson = (await poolResp.json()) as {
      circuits: Record<string, { state: string }>;
      summary: { openCircuits: number };
    };
    assert.equal(poolJson.circuits[breakerKey]?.state, "open");
    assert.ok(poolJson.summary.openCircuits >= 1);

    // Unauth write must fail 401
    const unauthReset = await fetch(
      `${server.url}/api/v1/pool/breakers/${encodeURIComponent(breakerKey)}/reset`,
      { method: "POST" }
    );
    assert.equal(unauthReset.status, 401);

    // ExceptionCenter approval bypass must be rejected (403)
    const approvalExcId = `exc:approval:${factory.id}:${cleanRunId}`;
    const bypassResp = await fetch(
      `${server.url}/api/v1/exceptions/${encodeURIComponent(approvalExcId)}/resolve`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ action: "approve" }),
      }
    );
    assert.equal(bypassResp.status, 403);

    // Resolve circuit_open exception via HTTP -> resets circuit breaker in pool
    const circuitExcId = `exc:circuit:${breakerKey}`;
    const resolveCircuitResp = await fetch(
      `${server.url}/api/v1/exceptions/${encodeURIComponent(circuitExcId)}/resolve`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ action: "reset_circuit", note: "Provider recovered" }),
      }
    );
    assert.equal(resolveCircuitResp.status, 200);
    assert.equal(kernel.pool.status().circuits[breakerKey]?.state, "closed");

    // 5. Global overview, scheduler endpoints, notifications endpoints
    const overviewResp = await fetch(`${server.url}/api/v1/global/overview?peers=0`);
    assert.equal(overviewResp.status, 200);
    const overview = (await overviewResp.json()) as {
      autonomyEnabled: boolean;
      factories: unknown[];
      sessions: { total: number; passed: number };
      scheduler: { running: boolean; ticks: number };
      exceptions: { openCount: number };
      notifications: { unreadCount: number };
    };
    assert.equal(overview.autonomyEnabled, true);
    assert.equal(overview.factories.length, 1);
    assert.ok(overview.sessions.passed >= 1);
    assert.equal(overview.scheduler.running, true);
    assert.ok(overview.scheduler.ticks >= 1);
    assert.ok(overview.exceptions.openCount >= 1);
    assert.ok(overview.notifications.unreadCount >= 2);

    const schedStatusResp = await fetch(`${server.url}/api/v1/scheduler/status`);
    assert.equal(schedStatusResp.status, 200);
    const schedTickResp = await fetch(`${server.url}/api/v1/scheduler/tick`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ waitForInFlight: true }),
    });
    assert.equal(schedTickResp.status, 200);

    const notifsResp = await fetch(`${server.url}/api/v1/notifications?unreadOnly=1`);
    assert.equal(notifsResp.status, 200);
    const notifsJson = (await notifsResp.json()) as {
      unreadCount: number;
      notifications: Array<{ id: string }>;
    };
    assert.ok(notifsJson.unreadCount >= 2);
    const firstNotifId = notifsJson.notifications[0]!.id;

    const markOneResp = await fetch(
      `${server.url}/api/v1/notifications/${encodeURIComponent(firstNotifId)}/read`,
      { method: "POST", headers: authHeaders }
    );
    assert.equal(markOneResp.status, 200);

    const markAllResp = await fetch(`${server.url}/api/v1/notifications/read-all`, {
      method: "POST",
      headers: authHeaders,
    });
    assert.equal(markAllResp.status, 200);
    assert.equal(kernel.notifications.list({ unreadOnly: true }).length, 0);

    // 6. MCP Parity for all 9 new Wave 2 tools
    const mcpList = await handleMcpJsonRpc(kernel, { id: 1, method: "tools/list" });
    const toolNames = ((mcpList?.result as { tools: Array<{ name: string }> }).tools ?? []).map((x) => x.name);
    for (const expectedTool of [
      "sf_global_overview",
      "sf_pool_status",
      "sf_pool_reset_breaker",
      "sf_scheduler_status",
      "sf_scheduler_tick",
      "sf_exceptions_list",
      "sf_exception_resolve",
      "sf_notifications_list",
      "sf_requirement_decompose",
    ]) {
      assert.ok(toolNames.includes(expectedTool), `MCP must expose ${expectedTool}`);
    }

    const mcpCall = async (toolName: string, args: Record<string, unknown>) => {
      const resp = await handleMcpJsonRpc(kernel, {
        id: 2,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      });
      assert.equal(resp?.error, undefined, `MCP ${toolName} failed: ${resp?.error?.message}`);
      return (resp?.result as { structuredContent: Record<string, unknown> }).structuredContent;
    };

    const mcpOverview = await mcpCall("sf_global_overview", { probeRemotePeers: false });
    assert.ok((mcpOverview.sessions as { total: number }).total >= 1);
    const mcpPool = await mcpCall("sf_pool_status", {});
    assert.ok(mcpPool.summary);
    const mcpSched = await mcpCall("sf_scheduler_status", {});
    assert.equal(mcpSched.running, true);
    const mcpTick = await mcpCall("sf_scheduler_tick", { waitForInFlight: true });
    assert.ok(typeof mcpTick.tick === "number");

    kernel.pool.recordFailure("mcp-test::model", "err");
    kernel.pool.recordFailure("mcp-test::model", "err");
    kernel.pool.recordFailure("mcp-test::model", "err");
    const mcpReset = await mcpCall("sf_pool_reset_breaker", { key: "mcp-test::model" });
    assert.equal((mcpReset.circuit as { state: string }).state, "closed");

    const mcpExcs = await mcpCall("sf_exceptions_list", { factoryId: factory.id });
    assert.ok((mcpExcs.count as number) >= 1);
    const mcpAck = await mcpCall("sf_exception_resolve", {
      id: approvalExcId,
      action: "acknowledge",
    });
    assert.equal(mcpAck.acknowledged, true);

    const mcpNotifs = await mcpCall("sf_notifications_list", { limit: 5 });
    assert.ok((mcpNotifs.count as number) >= 1);

    const mcpDecomp = await mcpCall("sf_requirement_decompose", {
      factoryId: factory.id,
      projectId: "demo-app",
      requirementId: "req-yellow-mcp",
      riskLevel: "yellow",
      tasks: [{ id: "mcp-yellow-task", goal: "Held for human approval" }],
    });
    assert.equal(mcpDecomp.requiresApproval, true);
    assert.equal(mcpDecomp.autoEnqueued, false);

    // Stop server cleanly before running standalone CLI commands on same homeDir
    await server.close();
    closed = true;
    assert.equal(readSchedulerLockHolder(resolveSchedulerLockPath(homeDir)), null);
    assert.equal(kernel.notifications.isRunning(), false);

    // 7. CLI Parity via built dist/src/cli.js
    const cliEntry = path.join(findPackageRoot(), "dist", "src", "cli.js");
    const runCli = async (args: string[]) => {
      const res = await execSilent({
        command: process.execPath,
        args: [cliEntry, ...args, "--home", homeDir],
        mode: "node-hidden",
        timeoutSec: 15,
      });
      assert.equal(res.exitCode, 0, `CLI failed (${args.join(" ")}): ${res.stderr}`);
      return JSON.parse(res.stdout) as Record<string, unknown>;
    };

    const cliPool = await runCli(["pool", "status"]);
    assert.ok(cliPool.summary);
    const cliPoolReset = await runCli(["pool", "reset", breakerKey]);
    assert.equal((cliPoolReset.circuit as { state: string }).state, "closed");

    const cliSchedStatus = await runCli(["scheduler", "status"]);
    assert.equal(cliSchedStatus.running, false);
    const cliSchedTick = await runCli(["scheduler", "tick"]);
    assert.equal(cliSchedTick.tick, 1);

    const cliExcList = await runCli(["exceptions", "list", "--factory", factory.id]);
    assert.ok((cliExcList.count as number) >= 1);

    // Resolve the stalled watchdog run via CLI cancel_run
    const wdExcId = `exc:watchdog:${factory.id}:${stalledRunId}:stalled`;
    // Note: stalledRunId is in "running" status without activeSessions entry, so ack works cleanly;
    // test ack & replan_hint on dirty reconciliation run via CLI:
    const recExcId = `exc:reconciliation:${factory.id}:${dirtyRunId}`;
    const cliExcAck = await runCli(["exceptions", "ack", recExcId]);
    assert.equal(cliExcAck.acknowledged, true);
    const cliExcResolve = await runCli([
      "exceptions",
      "resolve",
      recExcId,
      "--action",
      "discard_reconciliation",
      "--note",
      "Discarded via CLI",
    ]);
    assert.equal(cliExcResolve.resolved, true);
    assert.ok(wdExcId);

    const cliNotifs = await runCli(["notifications", "list", "--limit", "5"]);
    assert.ok((cliNotifs.count as number) >= 1);
    const notifIdForCli = (cliNotifs.notifications as Array<{ id: string }>)[0]!.id;
    const cliNotifRead = await runCli(["notifications", "read", notifIdForCli]);
    assert.equal(cliNotifRead.read, true);

    const cliDecomp = await runCli([
      "requirement",
      "decompose",
      "req-cli-green",
      "--project",
      "demo-app",
      "--factory",
      factory.id,
      "--risk",
      "green",
      "--no-enqueue",
      "--goal",
      "CLI decomposed task",
    ]);
    assert.equal(cliDecomp.requirementId, "req-cli-green");
    assert.equal((cliDecomp.specs as Array<{ status: string }>)[0]?.status, "created");
  });
});
