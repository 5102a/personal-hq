import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { writeJsonAtomic } from "../src/engine/gate.js";
import { execSilent } from "../src/exec/silent-exec.js";
import { cleanupSandboxReplay, createFactoryKernel } from "../src/kernel/index.js";
import { handleMcpJsonRpc } from "../src/mcp/handler.js";
import { startFactoryServer } from "../src/server/index.js";
import { digest } from "../src/state/actions.js";
import { recordTrace } from "../src/trace/store.js";

async function runGit(cwd: string, args: string[]): Promise<string> {
  const res = await execSilent({ command: "git", args, cwd, mode: "node-hidden" });
  assert.equal(res.exitCode, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

async function seedAnalyticsFixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-global-v07-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const homeDir = path.join(root, "sf-home");
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  await runGit(repoDir, ["init", "-b", "main"]);
  await runGit(repoDir, ["config", "user.email", "test@local"]);
  await runGit(repoDir, ["config", "user.name", "Test User"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "base v1\n", "utf8");
  await runGit(repoDir, ["add", "-A"]);
  await runGit(repoDir, ["commit", "-m", "init"]);
  const baseSha = await runGit(repoDir, ["rev-parse", "HEAD"]);

  const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
  const factory = kernel.registry.createManaged({ id: "ops", preset: "minimal" });
  const project = kernel.projects.upsert(
    { id: "demo", name: "Demo App", repo: repoDir, riskLevel: "green" },
    factory.id,
  );

  const seedRun = (
    runId: string,
    status: "passed" | "failed",
    startedAt: string,
    opts: { withCost?: boolean; model?: string; previousRunId?: string } = {},
  ) => {
    const runDir = path.join(factory.runsDir!, runId);
    fs.mkdirSync(runDir, { recursive: true });
    const state = {
      apiVersion: "software-factory/v1",
      kind: "RunState",
      runId,
      factoryId: factory.id,
      projectId: project.id,
      requirementId: "req-console",
      specId: "spec-console",
      specPath: path.join(factory.specsDir!, "spec-console.yaml"),
      configPath: factory.configPath,
      status,
      currentStage: "gate",
      approved: true,
      startedAt,
      updatedAt: startedAt,
      targetRepo: repoDir,
      baseBranch: "main",
      baseSha,
      worktreeBranch: `sf/${runId}`,
      worktreePath: runDir,
      plan: null,
      repairRound: 0,
      consecutiveSameCauseFailures: 0,
      lastFailureFingerprint: null,
      builderRouteIndex: 0,
      providersUsed: ["local-codex"],
      lastChecks: [],
      lastReview: null,
      commitSha: null,
      warnings: [],
      error: status === "failed" ? "provider_timeout" : null,
    };
    writeJsonAtomic(path.join(runDir, "state.json"), state);

    const receipt = {
      apiVersion: "software-factory/v1",
      kind: "RunReceipt",
      runId,
      factoryId: factory.id,
      projectId: project.id,
      requirementId: "req-console",
      specId: "spec-console",
      status,
      riskLevel: "green",
      startedAt,
      finishedAt: startedAt,
      durationMs: 1200,
      workspace: {
        targetRepo: repoDir,
        baseBranch: "main",
        worktreeBranch: `sf/${runId}`,
        worktreePath: runDir,
        commitSha: null,
        changedFiles: [],
        scopeViolations: [],
      },
      checks: [],
      review: null,
      repairRounds: 0,
      providersUsed: ["local-codex"],
      warnings: [],
      nextAction: status === "passed" ? "Done" : "Retry",
    };
    writeJsonAtomic(path.join(runDir, "receipt.json"), receipt);

    recordTrace(runDir, {
      kind: "run",
      type: "run.created",
      spanId: "run",
      status: "running",
      relatedRunId: opts.previousRunId,
    });
    recordTrace(runDir, {
      kind: "stage",
      spanId: "stage:build",
      parentSpanId: "run",
      stage: "build",
      nodeId: "build",
      type: "stage.started",
      status: "running",
    });
    recordTrace(runDir, {
      kind: "agent",
      spanId: "agent:build:1",
      parentSpanId: "stage:build",
      stage: "build",
      nodeId: "build",
      role: "builder",
      providerId: "local-codex",
      model: opts.model ?? "model-a",
      type: status === "passed" ? "agent.passed" : "agent.failed",
      status,
      reason: status === "failed" ? "provider_timeout" : undefined,
      durationMs: status === "passed" ? 900 : 1800,
    });
    if (opts.withCost) {
      recordTrace(runDir, {
        kind: "tool",
        spanId: "tool:build:1",
        parentSpanId: "agent:build:1",
        stage: "build",
        nodeId: "build",
        role: "builder",
        providerId: "local-codex",
        model: opts.model ?? "model-a",
        tool: "edit_file",
        type: "tool.passed",
        status: "passed",
        durationMs: 300,
        tokensIn: 500,
        tokensOut: 200,
        costUsd: 0.12,
      });
    }
    recordTrace(runDir, {
      kind: "check",
      spanId: "check:deterministic:1:0",
      parentSpanId: "run",
      stage: "verify",
      nodeId: "unit-tests",
      type: status === "passed" ? "check.passed" : "check.failed",
      status,
      reason: status === "failed" ? "test_failure" : undefined,
      durationMs: 250,
    });
    if (status === "passed") {
      recordTrace(runDir, {
        kind: "wait",
        spanId: "wait:approval",
        parentSpanId: "run",
        stage: "gate",
        nodeId: "gate",
        type: "wait.passed",
        status: "passed",
        waitingMs: 400,
      });
    }
    recordTrace(runDir, {
      kind: "run",
      type: `run.${status}`,
      spanId: "run",
      status,
      local: status,
      reason: status === "failed" ? "provider_timeout" : undefined,
      durationMs: status === "passed" ? 1150 : 2050,
      waitingMs: status === "passed" ? 400 : 0,
      evidenceRefs: [`receipt:${digest(receipt)}`],
    });
    return runDir;
  };

  seedRun("run-fail", "failed", "2026-03-01T10:00:00.000Z", {
    withCost: false,
    model: "model-old",
  });
  seedRun("run-pass", "passed", "2026-03-01T10:05:00.000Z", {
    withCost: true,
    model: "model-new",
    previousRunId: "run-fail",
  });

  return { root, homeDir, repoDir, baseSha, kernel, factory, project };
}

test("Trace Analytics SDK wiring, PersistentTraceIndex integration, and Sandbox Replay safety gate", async (t) => {
  const { homeDir, baseSha, kernel, factory, project } = await seedAnalyticsFixture(t);
  const scope = { factoryId: factory.id, projectId: project.id };

  // PersistentTraceIndex is populated by kernel.traces.list without breaking stamp semantics
  const stampBefore = kernel.traces.stamp("run-pass", scope);
  assert.ok(stampBefore);
  const listed = kernel.traces.list(scope);
  assert.equal(listed.length, 2);
  assert.ok(fs.existsSync(path.join(factory.runsDir!, ".trace-index.json")));
  assert.equal(kernel.traces.stamp("run-pass", scope), stampBefore);

  // Cold kernel reads from .trace-index.json cleanly
  const coldKernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
  assert.equal(coldKernel.traces.list(scope).length, 2);

  // compare
  const diff = kernel.traces.compare("run-fail", "run-pass", scope);
  assert.equal(diff.statusTransition.from, "failed");
  assert.equal(diff.statusTransition.to, "passed");
  assert.equal(diff.firstDivergenceSpanId, "agent:build:1");
  assert.equal(diff.routeDeltas[0]?.modelFrom, "model-old");
  assert.equal(diff.routeDeltas[0]?.modelTo, "model-new");
  assert.equal(diff.checkDiffs.find((c) => c.nodeId === "unit-tests")?.outcome, "fixed");
  assert.equal(diff.knownCostUsdA, null);
  assert.equal(diff.knownCostUsdB, 0.12);
  assert.equal(diff.knownCostDeltaUsd, null);

  // criticalPath
  const cp = kernel.traces.criticalPath("run-pass", scope);
  assert.equal(cp.runCount, 1);
  assert.equal(cp.waitingMs, 400);
  assert.ok(cp.activeExecutionMs > 0);
  assert.ok(cp.criticalPath.spans.length > 0);

  // diagnose
  const diag = kernel.traces.diagnose("run-fail", scope);
  assert.equal(diag.healthy, false);
  assert.equal(diag.failureMode, "timeout");
  assert.equal(diag.firstFailureSpan?.spanId, "agent:build:1");
  assert.ok(diag.remediationHints.length > 0);

  // costCoverage (honest unreported tracking)
  const cc = kernel.traces.costCoverage({ factoryId: factory.id, projectId: project.id });
  assert.equal(cc.totalRuns, 2);
  assert.equal(cc.reportedRuns, 1);
  assert.equal(cc.unreportedRuns, 1);
  assert.equal(cc.complete, false);
  assert.ok(Math.abs(cc.totalKnownCostUsd - 0.12) < 1e-9);
  assert.equal(cc.toolCoverage.toolSpanCount, 1);

  // sandboxReplay safety gate
  await assert.rejects(
    kernel.traces.sandboxReplay("run-fail", { ...scope, authorized: false }),
    /unauthorized/i,
  );
  const handle = await kernel.traces.sandboxReplay("run-fail", { ...scope, authorized: true });
  t.after(() => cleanupSandboxReplay(handle));
  assert.equal(handle.sandbox, true);
  assert.equal(handle.authorized, true);
  assert.equal(handle.baseSha, baseSha);
  assert.equal(handle.commitMode, "verify-only");
  assert.equal(handle.externalSideEffectsBlocked, true);
  assert.ok(fs.existsSync(handle.sandboxDir));
  await handle.cleanup();
  assert.equal(fs.existsSync(handle.sandboxDir), false);
});

test("HTTP Trace Analytics endpoints, Global Cost Coverage, Overview, and Web Console static serving", async (t) => {
  const { baseSha, kernel, factory, project } = await seedAnalyticsFixture(t);
  const server = await startFactoryServer({ kernel, port: 0, host: "127.0.0.1", writeDescriptor: false });
  t.after(() => server.close());

  const auth = { Authorization: `Bearer ${server.token}` };
  const traceBase = `${server.url}/api/v1/factories/${factory.id}/traces`;

  // Auth enforcement on new trace routes
  for (const suffix of [
    "/compare?runA=run-fail&runB=run-pass",
    "/run-fail/diagnose",
    "/run-pass/critical-path",
  ]) {
    assert.equal((await fetch(traceBase + suffix)).status, 401);
    assert.equal(
      (await fetch(traceBase + suffix, { headers: { ...auth, Origin: "https://evil.invalid" } })).status,
      403,
    );
  }
  assert.equal(
    (await fetch(traceBase + "/run-fail/sandbox-replay", { method: "POST", headers: auth, body: "{}" })).status,
    400,
  );
  assert.equal(
    (
      await fetch(traceBase + "/run-fail/sandbox-replay", {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ authorized: false }),
      })
    ).status,
    403,
  );

  // Valid compare / diagnose / critical-path
  const compareResp = await fetch(traceBase + `/compare?runA=run-fail&runB=run-pass&projectId=${project.id}`, {
    headers: auth,
  });
  assert.equal(compareResp.status, 200);
  const compareData = (await compareResp.json()) as {
    firstDivergenceSpanId: string;
    knownCostDeltaUsd: number | null;
  };
  assert.equal(compareData.firstDivergenceSpanId, "agent:build:1");
  assert.equal(compareData.knownCostDeltaUsd, null);

  const diagResp = await fetch(traceBase + `/run-fail/diagnose?projectId=${project.id}`, { headers: auth });
  assert.equal(diagResp.status, 200);
  const diagData = (await diagResp.json()) as { failureMode: string; healthy: boolean };
  assert.equal(diagData.healthy, false);
  assert.equal(diagData.failureMode, "timeout");

  const cpResp = await fetch(traceBase + `/run-pass/critical-path?projectId=${project.id}`, { headers: auth });
  assert.equal(cpResp.status, 200);
  const cpData = (await cpResp.json()) as { waitingMs: number; activeExecutionMs: number };
  assert.equal(cpData.waitingMs, 400);
  assert.ok(cpData.activeExecutionMs > 0);

  // Authorized sandbox replay via HTTP
  const sbxResp = await fetch(traceBase + `/run-fail/sandbox-replay?projectId=${project.id}`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ authorized: true }),
  });
  assert.equal(sbxResp.status, 200);
  const sbxData = (await sbxResp.json()) as {
    sandbox: boolean;
    authorized: boolean;
    sandboxDir: string;
    baseSha: string;
    commitMode: string;
    externalSideEffectsBlocked: boolean;
  };
  t.after(() => cleanupSandboxReplay(sbxData.sandboxDir));
  assert.equal(sbxData.sandbox, true);
  assert.equal(sbxData.authorized, true);
  assert.equal(sbxData.baseSha, baseSha);
  assert.equal(sbxData.commitMode, "verify-only");
  assert.equal(sbxData.externalSideEffectsBlocked, true);
  assert.ok(fs.existsSync(sbxData.sandboxDir));
  await cleanupSandboxReplay(sbxData.sandboxDir);

  // Global cost-coverage & overview
  const ccResp = await fetch(`${server.url}/api/v1/global/cost-coverage?factoryId=${factory.id}&projectId=${project.id}`);
  assert.equal(ccResp.status, 200);
  const ccData = (await ccResp.json()) as {
    totalRuns: number;
    reportedRuns: number;
    unreportedRuns: number;
    totalKnownCostUsd: number;
  };
  assert.equal(ccData.totalRuns, 2);
  assert.equal(ccData.reportedRuns, 1);
  assert.equal(ccData.unreportedRuns, 1);
  assert.ok(Math.abs(ccData.totalKnownCostUsd - 0.12) < 1e-9);

  const ovResp = await fetch(`${server.url}/api/v1/global/overview?peers=0`);
  assert.equal(ovResp.status, 200);
  const ovData = (await ovResp.json()) as {
    factories: unknown[];
    sessions: { total: number };
    versionCoherence?: { coherent: boolean; targets: unknown[] };
    costCoverage?: { unreportedRuns: number };
  };
  assert.equal(ovData.factories.length, 1);
  assert.equal(ovData.sessions.total, 2);
  assert.ok(ovData.versionCoherence);
  assert.equal(ovData.costCoverage?.unreportedRuns, 1);

  // Web static serving: / injects token, loads global.js & global.css, panel-global is active default
  const htmlResp = await fetch(server.url + "/");
  assert.equal(htmlResp.status, 200);
  const html = await htmlResp.text();
  assert.ok(html.includes(`<meta name="sf-daemon-token" content="${server.token}">`));
  assert.ok(html.includes('href="/global.css"'));
  assert.match(html, /<button[^>]*id="tab-global"[^>]*class="tab active"/);
  assert.match(html, /<section[^>]*id="panel-global"[^>]*class="tab-panel active"/);
  assert.doesNotMatch(html, /<section[^>]*id="panel-projects"[^>]*class="tab-panel active"/);
  for (const id of [
    "tab-projects",
    "panel-projects",
    "panel-trace",
    "trace-btn-compare",
    "trace-btn-critical",
    "trace-btn-diagnose",
    "trace-analytics-panel",
    "global-kpis",
    "global-topology-canvas",
    "global-pool-body",
    "global-requirements-body",
    "global-attention-body",
    "global-footer-summary",
    "topbar-peers",
    "version-coherence-badge",
    "btn-notifications-bell",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Missing expected DOM id #${id}`);
  }

  for (const asset of ["/global.js", "/global.css", "/app.js", "/trace.js", "/trace.css"]) {
    const resp = await fetch(server.url + asset);
    assert.equal(resp.status, 200, `Failed to serve ${asset}`);
    const body = await resp.text();
    if (asset === "/global.js") {
      assert.ok(body.includes("export function createGlobalConsole"));
      assert.doesNotMatch(body, /\b(Windows|Mac)\b/);
    }
  }
});

test("CLI and MCP parity for Trace Analytics and authorized sandbox-replay", async (t) => {
  const { homeDir, repoDir, factory, project } = await seedAnalyticsFixture(t);
  const cliEntry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");

  const runCli = async (args: string[]) =>
    execSilent({
      command: process.execPath,
      args: [cliEntry, ...args],
      cwd: process.cwd(),
      timeoutSec: 15,
      mode: "node-hidden",
    });

  const cmp = await runCli([
    "trace", "compare", "run-fail", "run-pass",
    "--factory", factory.id, "--project", project.id, "--home", homeDir,
  ]);
  assert.equal(cmp.exitCode, 0, cmp.stderr);
  assert.equal(JSON.parse(cmp.stdout).firstDivergenceSpanId, "agent:build:1");

  const diag = await runCli([
    "trace", "diagnose", "run-fail",
    "--factory", factory.id, "--project", project.id, "--home", homeDir,
  ]);
  assert.equal(diag.exitCode, 0, diag.stderr);
  assert.equal(JSON.parse(diag.stdout).failureMode, "timeout");

  const cp = await runCli([
    "trace", "critical-path", "run-pass",
    "--factory", factory.id, "--project", project.id, "--home", homeDir,
  ]);
  assert.equal(cp.exitCode, 0, cp.stderr);
  assert.equal(JSON.parse(cp.stdout).waitingMs, 400);

  const cc = await runCli(["trace", "cost-coverage", "--home", homeDir]);
  assert.equal(cc.exitCode, 0, cc.stderr);
  assert.equal(JSON.parse(cc.stdout).unreportedRuns, 1);

  // CLI sandbox-replay rejects without --authorized
  const unauthSbx = await runCli([
    "trace", "sandbox-replay", "run-fail",
    "--factory", factory.id, "--home", homeDir,
  ]);
  assert.notEqual(unauthSbx.exitCode, 0);
  assert.match(unauthSbx.stderr + unauthSbx.stdout, /authorized/i);

  // CLI sandbox-replay succeeds with --authorized
  const authSbx = await runCli([
    "trace", "sandbox-replay", "run-fail",
    "--factory", factory.id, "--project", project.id, "--home", homeDir, "--authorized",
  ]);
  assert.equal(authSbx.exitCode, 0, authSbx.stderr);
  const sbxJson = JSON.parse(authSbx.stdout) as {
    sandbox: boolean;
    sandboxDir: string;
    commitMode: string;
    cleanupNote: string;
  };
  assert.equal(sbxJson.sandbox, true);
  assert.equal(sbxJson.commitMode, "verify-only");
  assert.ok(sbxJson.cleanupNote);
  assert.ok(fs.existsSync(sbxJson.sandboxDir));
  await runGit(repoDir, ["worktree", "remove", "--force", sbxJson.sandboxDir]);
  fs.rmSync(path.dirname(sbxJson.sandboxDir), { recursive: true, force: true });

  // MCP tools parity
  const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
  const callMcp = (name: string, args: Record<string, unknown>) =>
    handleMcpJsonRpc(kernel, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });

  const mcpCompare = await callMcp("sf_trace_compare", {
    factoryId: factory.id,
    projectId: project.id,
    runIdA: "run-fail",
    runIdB: "run-pass",
  });
  assert.equal(
    (mcpCompare?.result as { structuredContent: { firstDivergenceSpanId: string } }).structuredContent.firstDivergenceSpanId,
    "agent:build:1",
  );

  const mcpDiag = await callMcp("sf_trace_diagnose", {
    factoryId: factory.id,
    projectId: project.id,
    runId: "run-fail",
  });
  assert.equal(
    (mcpDiag?.result as { structuredContent: { failureMode: string } }).structuredContent.failureMode,
    "timeout",
  );

  const mcpCp = await callMcp("sf_trace_critical_path", {
    factoryId: factory.id,
    projectId: project.id,
    runId: "run-pass",
    topN: 3,
  });
  assert.equal(
    (mcpCp?.result as { structuredContent: { waitingMs: number } }).structuredContent.waitingMs,
    400,
  );

  const mcpCc = await callMcp("sf_trace_cost_coverage", {
    factoryId: factory.id,
    projectId: project.id,
  });
  assert.equal(
    (mcpCc?.result as { structuredContent: { unreportedRuns: number } }).structuredContent.unreportedRuns,
    1,
  );
});
