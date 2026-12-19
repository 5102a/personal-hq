import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { recordTrace } from "../src/trace/store.js";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { decomposeRequirement } from "../src/delivery/decompose.js";
import { loadRunState, saveRunState } from "../src/engine/gate.js";
import { execSilent } from "../src/exec/silent-exec.js";
import {
  createFactoryKernel,
  isPidAlive,
  providerModelKey,
  readSchedulerLockHolder,
  resolveSchedulerLockPath,
  type RolePersistentState,
  type RunState,
} from "../src/kernel/index.js";
import { readReconciliationReport } from "../src/runtime/recovery.js";
import { startFactoryServer } from "../src/server/index.js";
import { recordSideEffect } from "../src/state/workspace-ledger.js";

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function initGitRepo(repoDir: string): Promise<{ headSha: string }> {
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "base.txt"), "base\n", "utf8");
  const git = async (...args: string[]) => {
    const res = await execSilent({ command: "git", args, cwd: repoDir, mode: "node-hidden" });
    assert.equal(res.exitCode, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout.trim();
  };
  await git("init", "-b", "main");
  await git("config", "user.name", "Trial Tester");
  await git("config", "user.email", "trial-tester@local");
  await git("add", "-A");
  await git("commit", "-m", "initial commit");
  const headSha = await git("rev-parse", "HEAD");
  return { headSha };
}

async function waitFor<T>(
  probe: () => Promise<T | undefined | null | false> | T | undefined | null | false,
  timeoutMs: number,
  message: string,
  intervalMs = 50
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result) return result;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms: ${message}`);
}

function writeScenarioFile(scenarioPath: string, filePath: string, content: string): void {
  fs.writeFileSync(
    scenarioPath,
    JSON.stringify(
      {
        plan: {
          summary: `Plan for ${filePath}`,
          steps: [`Write ${filePath}`],
          plannedFiles: [filePath],
          risks: [],
        },
        builds: {
          default: {
            summary: `Built ${filePath}`,
            operations: [{ action: "write", path: filePath, content }],
          },
        },
        review: {
          approved: true,
          summary: "Approved cleanly",
          blockers: [],
          suggestions: [],
        },
      },
      null,
      2
    ),
    "utf8"
  );
}

describe("v0.7 End-to-End Autonomous Trial Suite", () => {
  it("1. delivers 2 low-risk requirements autonomously with Trace evidence, quiet notifications, and global overview coverage", async (t) => {
    const tmp = makeTempDir(t, "sf-trial-s1-");
    const homeDir = path.join(tmp, "sf-home");
    const repoDir = path.join(tmp, "repo");
    await initGitRepo(repoDir);

    const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
    const factory = kernel.factories.create({
      id: "trial-factory",
      preset: "minimal",
      transportMode: "local-only",
      setDefault: true,
    });

    const scenarioPath = path.join(factory.rootDir, "scenario.json");
    writeScenarioFile(scenarioPath, "src/delivered.txt", "autonomous delivery ok\n");
    const cfgRaw = fs.readFileSync(factory.configPath, "utf8");
    fs.writeFileSync(
      factory.configPath,
      cfgRaw.replace(/kind:\s*mock/, `kind: mock\n    scenarioPath: ${scenarioPath.replace(/\\/g, "/")}`),
      "utf8"
    );

    kernel.projects.upsert(
      {
        id: "demo-app",
        name: "Demo App",
        repo: repoDir,
        baseBranch: "main",
        riskLevel: "green",
        allowedPaths: ["src/**", "tests/**"],
      },
      factory.id
    );

    const server = await startFactoryServer({
      kernel,
      homeDir,
      host: "127.0.0.1",
      port: 0,
      writeDescriptor: true,
      enableAutonomy: true,
      schedulerIntervalMs: 80,
      watchdogIntervalMs: 250,
    });
    let closed = false;
    t.after(async () => {
      if (!closed) await server.close();
    });

    assert.ok(server.descriptorPath && fs.existsSync(server.descriptorPath), "daemon.json should be written");
    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      "Content-Type": "application/json",
    };

    // Create 2 requirements: one via HTTP delivery API, one via kernel.requirements.save
    const reqAlphaResp = await fetch(
      `${server.url}/api/v1/factories/${factory.id}/delivery/requirements?projectId=demo-app`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          projectId: "demo-app",
          requirementId: "req-alpha",
          title: "Alpha low-risk feature",
          acceptance: ["Implement alpha deliverable"],
        }),
      }
    );
    assert.equal(reqAlphaResp.status, 200);

    kernel.requirements.save(
      {
        projectId: "demo-app",
        requirementId: "req-beta",
        title: "Beta low-risk feature",
        acceptance: ["Implement beta deliverable"],
      },
      factory.id
    );

    // Decompose both as green risk WorkOrders (one via HTTP delivery route, one via decomposeRequirement)
    const decompAlphaResp = await fetch(
      `${server.url}/api/v1/factories/${factory.id}/delivery/requirements/req-alpha/decompose`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          projectId: "demo-app",
          riskLevel: "green",
          tasks: [{ id: "alpha-wo", goal: "Implement alpha deliverable" }],
        }),
      }
    );
    assert.equal(decompAlphaResp.status, 200);
    const decompAlpha = (await decompAlphaResp.json()) as {
      requiresApproval: boolean;
      autoEnqueued: boolean;
      specs: Array<{ specId: string; status: string }>;
    };
    assert.equal(decompAlpha.requiresApproval, false);
    assert.equal(decompAlpha.autoEnqueued, true);
    assert.equal(decompAlpha.specs[0]?.status, "enqueued");

    const decompBeta = await decomposeRequirement({
      kernel,
      factoryId: factory.id,
      projectId: "demo-app",
      requirementId: "req-beta",
      riskLevel: "green",
      tasks: [{ id: "beta-wo", goal: "Implement beta deliverable" }],
    });
    assert.equal(decompBeta.requiresApproval, false);
    assert.equal(decompBeta.autoEnqueued, true);
    assert.equal(decompBeta.specs[0]?.status, "enqueued");

    // Wait for resident AutonomousScheduler to execute and pass both WorkOrders
    const passedSessions = await waitFor(
      () => {
        const list = kernel.sessions.list({ factoryId: factory.id });
        const alpha = list.find((s) => s.specId === "alpha-wo" && s.status === "passed");
        const beta = list.find((s) => s.specId === "beta-wo" && s.status === "passed");
        return alpha && beta ? { alpha, beta } : null;
      },
      20_000,
      "AutonomousScheduler did not complete both green requirements in time"
    );

    // Verify full Trace evidence for both completed runs
    for (const sess of [passedSessions.alpha, passedSessions.beta]) {
      const replayResp = await fetch(
        `${server.url}/api/v1/factories/${factory.id}/traces/${encodeURIComponent(sess.sessionId)}/replay?projectId=demo-app`,
        { headers: { Authorization: `Bearer ${server.token}` } }
      );
      assert.equal(replayResp.status, 200);
      const replay = (await replayResp.json()) as {
        summary: { status: string; requirementId?: string };
        events: Array<{ kind: string; type: string; stage?: string }>;
      };
      assert.equal(replay.summary.status, "passed");
      assert.ok(replay.events.some((e) => e.kind === "run" && e.type === "run.passed"));
      assert.ok(replay.events.some((e) => e.kind === "stage" && e.stage === "plan"));
      assert.ok(replay.events.some((e) => e.kind === "stage" && e.stage === "build"));
      assert.ok(replay.events.some((e) => e.kind === "agent"));

      const diag = kernel.traces.diagnose(sess.sessionId, { factoryId: factory.id, projectId: "demo-app" });
      assert.equal(diag.healthy, true);

      const cp = kernel.traces.criticalPath(sess.sessionId, { factoryId: factory.id, projectId: "demo-app" });
      assert.equal(cp.runCount, 1);
      assert.ok(cp.criticalPath.spans.length > 0);
    }

    // Delivery API confirms both requirements passed local gate
    const reqListResp = await fetch(
      `${server.url}/api/v1/factories/${factory.id}/delivery/requirements?projectId=demo-app`
    );
    assert.equal(reqListResp.status, 200);
    const reqList = (await reqListResp.json()) as {
      requirements: Array<{ requirementId: string; local: string; workOrders: Array<{ runs: unknown[] }> }>;
    };
    const alphaReq = reqList.requirements.find((r) => r.requirementId === "req-alpha");
    const betaReq = reqList.requirements.find((r) => r.requirementId === "req-beta");
    assert.equal(alphaReq?.local, "passed");
    assert.equal(betaReq?.local, "passed");
    assert.equal(alphaReq?.workOrders[0]?.runs.length, 1);
    assert.equal(betaReq?.workOrders[0]?.runs.length, 1);

    // QuietNotifier emitted completion notifications only (no intermediate noise)
    const notifResp = await fetch(`${server.url}/api/v1/notifications?factoryId=${factory.id}`);
    assert.equal(notifResp.status, 200);
    const notifJson = (await notifResp.json()) as {
      unreadCount: number;
      count: number;
      notifications: Array<{ category: string; runId?: string; source: string; metadata?: Record<string, unknown> }>;
    };
    assert.equal(notifJson.count, 2, "QuietNotifier must emit exactly 2 completion notifications and filter noise");
    assert.equal(notifJson.unreadCount, 2);
    assert.equal(
      notifJson.notifications.every((n) => n.category === "delivery_completed"),
      true
    );
    const notifiedRuns = new Set(notifJson.notifications.map((n) => n.runId));
    assert.equal(notifiedRuns.has(passedSessions.alpha.sessionId), true);
    assert.equal(notifiedRuns.has(passedSessions.beta.sessionId), true);

    // Global overview reflects delivered sessions, active scheduler, and honest cost coverage
    const overviewResp = await fetch(`${server.url}/api/v1/global/overview?peers=0`);
    assert.equal(overviewResp.status, 200);
    const overview = (await overviewResp.json()) as {
      autonomyEnabled: boolean;
      sessions: { total: number; passed: number; failed: number };
      scheduler: { running: boolean; dispatchedCount: number };
      exceptions: { openCount: number };
      notifications: { unreadCount: number };
      costCoverage: {
        totalRuns: number;
        reportedRuns: number;
        unreportedRuns: number;
        complete: boolean;
        totalKnownCostUsd: number;
        byRequirement: Record<string, { runCount: number; unreportedRuns: number }>;
      };
    };
    assert.equal(overview.autonomyEnabled, true);
    assert.equal(overview.sessions.total, 2);
    assert.equal(overview.sessions.passed, 2);
    assert.equal(overview.sessions.failed, 0);
    assert.equal(overview.scheduler.running, true);
    assert.ok(overview.scheduler.dispatchedCount >= 2);
    assert.equal(overview.exceptions.openCount, 0);
    assert.equal(overview.notifications.unreadCount, 2);
    assert.equal(overview.costCoverage.totalRuns, 2);
    assert.equal(overview.costCoverage.reportedRuns, 0);
    assert.equal(overview.costCoverage.unreportedRuns, 2);
    assert.equal(overview.costCoverage.complete, false);
    assert.equal(overview.costCoverage.totalKnownCostUsd, 0);
    assert.equal(overview.costCoverage.byRequirement["req-alpha"]?.runCount, 1);
    assert.equal(overview.costCoverage.byRequirement["req-beta"]?.runCount, 1);

    await server.close();
    closed = true;
    assert.equal(fs.existsSync(server.descriptorPath!), false, "daemon.json should be cleaned up on close");
    assert.equal(readSchedulerLockHolder(resolveSchedulerLockPath(homeDir)), null);
  });

  it("2. handles mid-flight daemon restart with safe_auto_resume vs needs_reconciliation split", async (t) => {
    const tmp = makeTempDir(t, "sf-trial-s2-");
    const homeDir = path.join(tmp, "sf-home");
    const repoDir = path.join(tmp, "repo");
    const { headSha } = await initGitRepo(repoDir);

    // Seed factory and crashed sessions prior to server boot
    const seedKernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
    const factory = seedKernel.factories.create({
      id: "restart-factory",
      preset: "minimal",
      transportMode: "local-only",
      setDefault: true,
    });
    const scenarioPath = path.join(factory.rootDir, "scenario.json");
    writeScenarioFile(scenarioPath, "src/resumed-output.txt", "resumed cleanly\n");
    const cfgRaw = fs.readFileSync(factory.configPath, "utf8");
    fs.writeFileSync(
      factory.configPath,
      cfgRaw.replace(/runtime:\r?\n/, "runtime:\n  recoveryMode: startup\n").replace(/kind:\s*mock/, `kind: mock\n    scenarioPath: ${scenarioPath.replace(/\\/g, "/")}`),
      "utf8"
    );

    seedKernel.projects.upsert(
      {
        id: "demo-app",
        repo: repoDir,
        baseBranch: "main",
        riskLevel: "green",
        allowedPaths: ["src/**", "tests/**"],
      },
      factory.id
    );

    const specA = seedKernel.factories.createSpec(factory.id, {
      id: "clean-plan-spec",
      project: "demo-app",
      riskLevel: "green",
      goal: "Complete after clean plan-stage crash",
    });
    const specB = seedKernel.factories.createSpec(factory.id, {
      id: "dirty-build-spec",
      project: "demo-app",
      riskLevel: "green",
      goal: "Never auto-retry after dirty build crash",
    });

    // Run A: crashed in read-only plan stage with clean worktree and matching baseSha
    const runIdA = "run-crash-plan-a";
    const runDirA = path.join(factory.runsDir, runIdA);
    fs.mkdirSync(runDirA, { recursive: true });
    const baseRunState: RunState = {
      apiVersion: "software-factory/v1",
      kind: "RunState",
      runId: runIdA,
      factoryId: factory.id,
      projectId: "demo-app",
      pipelineId: "feature-dev",
      specId: "clean-plan-spec",
      specPath: specA.specPath,
      configPath: factory.configPath,
      status: "running",
      currentStage: "plan",
      approved: false,
      startedAt: new Date(Date.now() - 20_000).toISOString(),
      updatedAt: new Date(Date.now() - 10_000).toISOString(),
      targetRepo: repoDir,
      baseBranch: "main",
      baseSha: headSha,
      worktreeBranch: `factory/${runIdA}`,
      worktreePath: path.join(runDirA, "worktree"),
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
    saveRunState(runDirA, baseRunState);
    fs.writeFileSync(path.join(runDirA, "trace-owner.json"), JSON.stringify({ pid: 1, nonce: "dead-a" }), "utf8");

    // Run B: crashed in mutating build stage with dirty worktree and recorded side effect
    const runIdB = "run-crash-build-b";
    const runDirB = path.join(factory.runsDir, runIdB);
    const dirtyWorktree = path.join(runDirB, "worktree");
    fs.mkdirSync(runDirB, { recursive: true });
    const wtRes = await execSilent({
      command: "git",
      args: ["worktree", "add", "-b", `factory/${runIdB}`, dirtyWorktree, headSha],
      cwd: repoDir,
      mode: "node-hidden",
    });
    assert.equal(wtRes.exitCode, 0, wtRes.stderr);
    fs.mkdirSync(path.join(dirtyWorktree, "src"), { recursive: true });
    fs.writeFileSync(path.join(dirtyWorktree, "src", "partial.txt"), "uncommitted build edit\n", "utf8");
    saveRunState(runDirB, {
      ...baseRunState,
      runId: runIdB,
      specId: "dirty-build-spec",
      specPath: specB.specPath,
      currentStage: "build",
      worktreeBranch: `factory/${runIdB}`,
      worktreePath: dirtyWorktree,
      worktreeCreated: true,
    });
    fs.writeFileSync(path.join(runDirB, "trace-owner.json"), JSON.stringify({ pid: 1, nonce: "dead-b" }), "utf8");
    recordSideEffect(factory.rootDir, runDirB, {
      factoryId: factory.id,
      runId: runIdB,
      nodeId: "build",
      kind: "code_diff",
      path: dirtyWorktree,
      summary: "Partial mutating build output",
    });

    for (const [id, dir] of [[runIdA, runDirA], [runIdB, runDirB]] as const) {
      const invalid = await seedKernel.recovery.reconcileRun(id, factory.id);
      assert(invalid.holds.includes("owner_invalid"));
      assert.equal(loadRunState(dir).status, "running");
      fs.unlinkSync(path.join(dir, "trace-owner.json"));
      const traceRuntime = new URL("../src/trace/runtime.js", import.meta.url);
      const runDirEnv = { ...process.env, SF_TRACE_RUN_DIR: dir };
      const deadInstance = spawnSync(process.execPath, ["--input-type=module", "-e",
        `import {claimTraceOwner} from "${traceRuntime}"; console.log(process.pid); claimTraceOwner(process.env.SF_TRACE_RUN_DIR);`],
      { windowsHide: true, encoding: "utf8", env: runDirEnv });
      assert.equal(deadInstance.status, 0, deadInstance.stderr);
      const deadPid = Number(deadInstance.stdout.trim());
      assert.ok(deadPid > 0 && !isPidAlive(deadPid), "crash simulation must use a genuinely exited process");
      const deadOwner = JSON.parse(fs.readFileSync(path.join(dir, "trace-owner.json"), "utf8"));
      assert.equal(deadOwner.pid, deadPid);
      if (process.platform === "win32") assert.ok(deadOwner.instanceId, "Windows crash owner must carry an instance token");
      recordTrace(dir, { kind: "run", type: "run.created", spanId: "run", status: "running", source: "engine" });
      const preflight = await seedKernel.recovery.reconcileRun(id, factory.id);
      assert.equal(preflight.mode, "startup");
      assert.equal(preflight.canApply, true, preflight.reason);
      assert.equal(preflight.proposedStatus, id === runIdA ? "waiting_inputs" : "failed_error");
    }

    // Simulate daemon restart with a fresh kernel & server
    const server = await startFactoryServer({
      homeDir,
      host: "127.0.0.1",
      port: 0,
      writeDescriptor: true,
      enableAutonomy: true,
      schedulerIntervalMs: 80,
      watchdogIntervalMs: 250,
    });
    let closed = false;
    t.after(async () => {
      if (!closed) await server.close();
    });

    // Run A must be safe_auto_resume -> picked up by AutonomousScheduler -> completed ("passed")
    const stateA = await waitFor(
      () => {
        const s = loadRunState(runDirA);
        return s.status === "passed" ? s : null;
      },
      20_000,
      "Run A (clean plan crash) was not safely auto-resumed and completed by scheduler"
    );
    assert.equal(stateA.status, "passed");
    assert.equal(fs.existsSync(path.join(runDirA, "reconciliation.json")), false);
    const traceA = server.kernel.traces.get(runIdA, { factoryId: factory.id });
    assert.equal(traceA.summary.status, "passed");
    assert.ok(
      traceA.events.some((e) => e.kind === "wait" && e.type === "wait.started" && e.source === "recovery"),
      "Run A trace must record recovery wait.started"
    );
    assert.ok(
      traceA.events.some((e) => e.kind === "run" && e.type === "run.resumed"),
      "Run A trace must record run.resumed"
    );
    assert.ok(
      traceA.events.some((e) => e.kind === "run" && e.type === "run.passed"),
      "Run A trace must record run.passed"
    );

    // Run B must be needs_reconciliation and NEVER auto-retried
    const stateB = loadRunState(runDirB);
    assert.equal(stateB.status, "failed_error");
    assert.match(stateB.error ?? "", /^needs_reconciliation:/);
    const recReport = readReconciliationReport(runDirB);
    assert.ok(recReport, "reconciliation.json must be written for Run B");
    assert.equal(recReport.classification, "needs_reconciliation");
    assert.equal(recReport.lastStage, "build");
    assert.ok(recReport.dirtyFiles.some((f) => f.includes("partial.txt")));
    assert.ok(recReport.sideEffectsCount >= 1);

    const dirtySpecSessions = server.kernel.sessions
      .list({ factoryId: factory.id })
      .filter((s) => s.specId === "dirty-build-spec");
    assert.equal(dirtySpecSessions.length, 1, "Dirty build crash must NEVER be auto-retried");

    // Verify ExceptionCenter HTTP API surfaces Run B reconciliation
    const excResp = await fetch(`${server.url}/api/v1/exceptions?factoryId=${factory.id}`);
    assert.equal(excResp.status, 200);
    const excJson = (await excResp.json()) as {
      exceptions: Array<{ id: string; category: string; severity: string; runId?: string }>;
    };
    const recExc = excJson.exceptions.find((e) => e.runId === runIdB && e.category === "needs_reconciliation");
    assert.ok(recExc, "ExceptionCenter must surface needs_reconciliation for Run B");
    assert.equal(recExc.severity, "critical");

    // Verify QuietNotifier emitted human_intervention_required for Run B and delivery_completed for Run A
    const notifResp = await fetch(`${server.url}/api/v1/notifications?factoryId=${factory.id}`);
    assert.equal(notifResp.status, 200);
    const notifJson = (await notifResp.json()) as {
      notifications: Array<{ category: string; runId?: string; source: string }>;
    };
    assert.ok(
      notifJson.notifications.some(
        (n) => n.category === "human_intervention_required" && n.runId === runIdB
      ),
      "QuietNotifier must emit human_intervention_required for Run B"
    );
    assert.ok(
      notifJson.notifications.some(
        (n) => n.category === "delivery_completed" && n.runId === runIdA
      ),
      "QuietNotifier must emit delivery_completed for auto-resumed Run A"
    );

    await server.close();
    closed = true;
  });

  it("3. opens circuit breaker on consecutive primary failures, skips open primary via fallback, and reflects state & recovery in ExceptionCenter/QuietNotifier", async (t) => {
    const tmp = makeTempDir(t, "sf-trial-s3-");
    const homeDir = path.join(tmp, "sf-home");
    const repoDir = path.join(tmp, "repo");
    await initGitRepo(repoDir);

    let primaryHealthy = false;
    let primaryCalls = 0;
    let secondaryCalls = 0;

    const llmServer = http.createServer((req, res) => {
      if (!req.url?.includes("/chat/completions")) {
        res.writeHead(404);
        res.end();
        return;
      }
      let body = "";
      req.on("data", (chunk) => {
        body += chunk.toString("utf8");
      });
      req.on("end", () => {
        const parsed = body ? (JSON.parse(body) as { model?: string }) : {};
        if (parsed.model === "model-secondary") {
          secondaryCalls += 1;
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "secondary outage" } }));
          return;
        }
        primaryCalls += 1;
        if (!primaryHealthy) {
          res.writeHead(429, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "primary rate limited" } }));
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
                    steps: ["Write src/breaker-out.txt"],
                    plannedFiles: ["src/breaker-out.txt"],
                    risks: [],
                  }),
                },
              },
            ],
          })
        );
      });
    });

    await new Promise<void>((resolve) => llmServer.listen(0, "127.0.0.1", () => resolve()));
    t.after(() => llmServer.close());
    const addr = llmServer.address() as { port: number };

    const factoryDir = path.join(tmp, "factory");
    const specsDir = path.join(factoryDir, "specs");
    fs.mkdirSync(specsDir, { recursive: true });
    const scenarioPath = path.join(factoryDir, "scenario.json");
    writeScenarioFile(scenarioPath, "src/breaker-out.txt", "fallback ok\n");

    const configPath = path.join(factoryDir, "factory.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          apiVersion: "software-factory/v1",
          kind: "FactoryConfig",
          metadata: { name: "breaker-factory" },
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
              model: "model-primary",
              timeoutSec: 5,
            },
            "secondary-llm": {
              kind: "openai-compatible",
              baseUrl: `http://127.0.0.1:${addr.port}/v1`,
              model: "model-secondary",
              timeoutSec: 5,
            },
            "fallback-mock": {
              kind: "mock",
              scenarioPath,
            },
          },
          roles: {
            planner: {
              primary: { provider: "primary-llm", model: "model-primary" },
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
    kernel.factories.register({ id: "breaker-factory", configPath });

    const server = await startFactoryServer({
      kernel,
      homeDir,
      host: "127.0.0.1",
      port: 0,
      writeDescriptor: true,
      enableAutonomy: true,
      schedulerIntervalMs: 150,
      watchdogIntervalMs: 400,
    });
    let closed = false;
    t.after(async () => {
      if (!closed) await server.close();
    });

    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      "Content-Type": "application/json",
    };

    const fallbackSpecPath = path.join(specsDir, "breaker-fallback.json");
    fs.writeFileSync(
      fallbackSpecPath,
      JSON.stringify(
        {
          apiVersion: "software-factory/v1",
          kind: "WorkOrder",
          metadata: { id: "breaker-fallback", title: "Breaker Fallback", riskLevel: "green" },
          target: { repo: repoDir, baseBranch: "main" },
          intent: { goal: "Deliver via fallback when primary trips", requirements: ["Write src/breaker-out.txt"] },
          scope: { allowedPaths: ["src/**"] },
          gates: { review: { enabled: true, requireApprove: true } },
        },
        null,
        2
      ),
      "utf8"
    );

    const cascadeFailSpecPath = path.join(specsDir, "breaker-cascade-fail.json");
    fs.writeFileSync(
      cascadeFailSpecPath,
      JSON.stringify(
        {
          apiVersion: "software-factory/v1",
          kind: "WorkOrder",
          metadata: { id: "breaker-cascade-fail", title: "Breaker Cascade Fail", riskLevel: "green" },
          pipeline: {
            roleOverrides: {
              planner: {
                primary: { provider: "primary-llm", model: "model-primary" },
                fallback: [{ provider: "secondary-llm", model: "model-secondary" }],
              },
            },
          },
          target: { repo: repoDir, baseBranch: "main" },
          intent: { goal: "Fail when all fallbacks fail", requirements: ["Fail cleanly"] },
          scope: { allowedPaths: ["src/**"] },
          gates: { review: { enabled: true, requireApprove: true } },
        },
        null,
        2
      ),
      "utf8"
    );

    // 1. Trip primary breaker (threshold = 3) while fallback-mock delivers each run
    for (let i = 0; i < 3; i++) {
      const res = await kernel.sessions.start({
        factoryId: "breaker-factory",
        specPath: fallbackSpecPath,
        wait: true,
      });
      assert.equal(res.status, "passed");
    }
    assert.equal(primaryCalls, 3);

    const primaryKey = providerModelKey("primary-llm", "model-primary");
    const poolResp = await fetch(`${server.url}/api/v1/pool/runtime`);
    assert.equal(poolResp.status, 200);
    const poolTripped = (await poolResp.json()) as {
      circuits: Record<string, { state: string; consecutiveFailures: number; cooldownUntil: string | null }>;
    };
    assert.equal(poolTripped.circuits[primaryKey]?.state, "open");
    assert.equal(poolTripped.circuits[primaryKey]?.consecutiveFailures, 3);
    assert.ok(poolTripped.circuits[primaryKey]?.cooldownUntil);

    // ExceptionCenter reflects open breaker
    const openExcResp = await fetch(`${server.url}/api/v1/exceptions?category=circuit_open`);
    assert.equal(openExcResp.status, 200);
    const openExcJson = (await openExcResp.json()) as {
      count: number;
      exceptions: Array<{ id: string; category: string; metadata?: { circuitKey?: string } }>;
    };
    assert.equal(openExcJson.count, 1);
    const circuitExcId = `exc:circuit:${primaryKey}`;
    assert.equal(openExcJson.exceptions[0]?.id, circuitExcId);

    // 2. Subsequent run MUST skip open primary without calling HTTP endpoint and succeed via fallback
    const skippedRun = await kernel.sessions.start({
      factoryId: "breaker-factory",
      specPath: fallbackSpecPath,
      wait: true,
    });
    assert.equal(skippedRun.status, "passed");
    assert.equal(primaryCalls, 3, "open circuit breaker must skip primary without wasting attempts");

    const skippedTrace = kernel.traces.get(skippedRun.sessionId, { factoryId: "breaker-factory" });
    const plannerAgents = skippedTrace.projection.spans.filter(
      (s) => s.kind === "agent" && s.role === "planner"
    );
    assert.ok(plannerAgents.length >= 1);
    assert.equal(
      plannerAgents.some((s) => s.providerId === "primary-llm"),
      false,
      "skipped primary must not record an agent execution span"
    );
    assert.equal(
      plannerAgents.some((s) => s.providerId === "fallback-mock" && s.status === "passed"),
      true
    );

    // 3. Cascade failure when fallback also fails -> QuietNotifier emits critical_failure
    const cascadeRun = await kernel.sessions.start({
      factoryId: "breaker-factory",
      specPath: cascadeFailSpecPath,
      wait: true,
    });
    assert.equal(cascadeRun.status, "failed_error");
    assert.equal(primaryCalls, 3, "open primary must still be skipped during cascade");
    assert.equal(secondaryCalls, 1);

    const notifsAfterCascade = await fetch(`${server.url}/api/v1/notifications?factoryId=breaker-factory`);
    const notifsJson = (await notifsAfterCascade.json()) as {
      notifications: Array<{ category: string; runId?: string }>;
    };
    assert.ok(
      notifsJson.notifications.some((n) => n.category === "critical_failure" && n.runId === cascadeRun.sessionId),
      "QuietNotifier must emit critical_failure when fallback cascade fails"
    );
    assert.ok(
      notifsJson.notifications.some((n) => n.category === "delivery_completed" && n.runId === skippedRun.sessionId),
      "QuietNotifier must emit delivery_completed for fallback delivery"
    );

    // 4. Recovery: restore primary health and reset circuit via ExceptionCenter API -> subsequent run uses primary
    primaryHealthy = true;
    const resolveResp = await fetch(
      `${server.url}/api/v1/exceptions/${encodeURIComponent(circuitExcId)}/resolve`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ action: "reset_circuit", note: "Primary provider recovered" }),
      }
    );
    assert.equal(resolveResp.status, 200);

    const openAfterReset = await (await fetch(`${server.url}/api/v1/exceptions?category=circuit_open`)).json() as {
      count: number;
    };
    assert.equal(openAfterReset.count, 0, "circuit_open exception must clear once circuit resets");

    const recoveredRun = await kernel.sessions.start({
      factoryId: "breaker-factory",
      specPath: fallbackSpecPath,
      wait: true,
    });
    assert.equal(recoveredRun.status, "passed");
    assert.equal(primaryCalls, 4, "recovered circuit must resume calling primary provider");
    assert.equal(kernel.pool.status().circuits[primaryKey]?.state, "closed");

    const roleStatePath = path.join(factoryDir, "roles", "planner", "state.json");
    const roleState = JSON.parse(fs.readFileSync(roleStatePath, "utf8")) as RolePersistentState;
    assert.equal(roleState.providerMetrics[primaryKey]?.cooldownUntil, null);

    await server.close();
    closed = true;
  });
});
