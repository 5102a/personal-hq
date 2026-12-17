import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { execSilent } from "../src/exec/silent-exec.js";
import {
  AutonomousScheduler,
  createFactoryKernel,
  resolveKernelException,
  ScopeLockManager,
  type CreateParallelPlanResult,
  type IntegrationReceipt,
  type ParallelPlanRecord,
} from "../src/kernel/index.js";
import { handleMcpJsonRpc } from "../src/mcp/handler.js";
import { startFactoryServer } from "../src/server/index.js";
import { commitWorktree } from "../src/workspace/git-worktree.js";

const { buildParallelDagLayout } = await import(
  new URL("../../web/trace-graph.js", import.meta.url).href
);

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function runGit(repoDir: string, ...args: string[]): Promise<string> {
  const res = await execSilent({ command: "git", args, cwd: repoDir, mode: "node-hidden" });
  assert.equal(res.exitCode, 0, `git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  return res.stdout.trim();
}

async function initTempGitRepo(repoDir: string): Promise<{ baseSha: string }> {
  fs.mkdirSync(path.join(repoDir, "src", "backend"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "src", "frontend"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "tests"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, ".github", "workflows"), { recursive: true });

  fs.writeFileSync(
    path.join(repoDir, "package.json"),
    JSON.stringify({ name: "parallel-trial-app", type: "module" }, null, 2),
    "utf8"
  );
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Parallel Trial App\n", "utf8");
  fs.writeFileSync(
    path.join(repoDir, ".github", "workflows", "ci.yml"),
    "name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n",
    "utf8"
  );

  await runGit(repoDir, "init", "-b", "main");
  await runGit(repoDir, "config", "user.name", "Parallel Tester");
  await runGit(repoDir, "config", "user.email", "parallel-tester@local");
  await runGit(repoDir, "add", "-A");
  await runGit(repoDir, "commit", "-m", "initial commit");
  const baseSha = await runGit(repoDir, "rev-parse", "HEAD");
  return { baseSha };
}

function writeGreenSpec(params: {
  specsDir: string;
  id: string;
  repoDir: string;
  requirementId: string;
  allowedPaths: string[];
}): string {
  fs.mkdirSync(params.specsDir, { recursive: true });
  const specPath = path.join(params.specsDir, `${params.id}.yaml`);
  fs.writeFileSync(
    specPath,
    `apiVersion: software-factory/v1
kind: WorkOrder
metadata:
  id: ${params.id}
  title: Parallel slice ${params.id}
  requirementId: ${params.requirementId}
  riskLevel: green
target:
  repo: ${params.repoDir.replace(/\\/g, "/")}
  baseBranch: main
intent:
  goal: Implement ${params.id}
  requirements:
    - Deliver ${params.id} cleanly within allowedPaths
scope:
  allowedPaths:
${params.allowedPaths.map((p) => `    - "${p}"`).join("\n")}
gates:
  review:
    enabled: true
    requireApprove: false
`,
    "utf8"
  );
  return specPath;
}

describe("v0.8 Hard Gate 2: Parallel DAG Wiring, Auto-Integration, Selective Rollback & Conflict Escalation", () => {
  it("1. plans 3-branch multi-module DAG, checks static overlaps & runtime mutexes, executes in worktrees, auto-integrates, and verifies HTTP/CLI/MCP/Web", async (t) => {
    const tmp = makeTempDir(t, "sf-v08-gate1-");
    const homeDir = path.join(tmp, "sf-home");
    const repoDir = path.join(tmp, "repo");
    const { baseSha } = await initTempGitRepo(repoDir);

    const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
    const factory = kernel.factories.create({
      id: "parallel-factory",
      preset: "minimal",
      transportMode: "local-only",
      setDefault: true,
    });
    fs.writeFileSync(factory.configPath,
      fs.readFileSync(factory.configPath, "utf8").replace(/runtime:\r?\n/, "runtime:\n  commitMode: commit\n"));

    kernel.projects.upsert(
      {
        id: "multi-mod",
        name: "Multi-Module App",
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
      enableAutonomy: false,
    });
    t.after(async () => {
      await server.close();
    });

    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      "Content-Type": "application/json",
    };

    // 1a. Verify static overlap detection + auto_serialize on overlapping plan via HTTP
    const unauthPlan = await fetch(`${server.url}/api/v1/factories/${factory.id}/parallel/plans`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectId: "multi-mod",
        requirementId: "req-unauth",
        nodes: [{ id: "a", dependsOn: [] }],
      }),
    });
    assert.equal(unauthPlan.status, 401);

    const overlapResp = await fetch(`${server.url}/api/v1/factories/${factory.id}/parallel/plans`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        planId: "plan-overlap-check",
        projectId: "multi-mod",
        requirementId: "req-overlap",
        overlapPolicy: "auto_serialize",
        nodes: [
          { id: "api-a", role: "builder", dependsOn: [], allowedPaths: ["src/backend/**"] },
          { id: "api-b", role: "builder", dependsOn: [], allowedPaths: ["src/backend/users.mjs"] },
          { id: "ui-a", role: "builder", dependsOn: [], allowedPaths: ["src/frontend/**"] },
        ],
      }),
    });
    assert.equal(overlapResp.status, 201);
    const overlapPlan = (await overlapResp.json()) as CreateParallelPlanResult;
    assert.equal(overlapPlan.validation.valid, true);
    assert.equal(overlapPlan.overlaps.length, 1);
    assert.equal(overlapPlan.addedEdges.length, 1);
    assert.deepEqual(overlapPlan.addedEdges[0], { from: "api-a", to: "api-b" });

    // 1b. Plan 3-branch multi-module requirement (backend + frontend parallel, tests depends on both)
    const planResp = await fetch(`${server.url}/api/v1/factories/${factory.id}/parallel/plans`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        planId: "plan-3-branch",
        projectId: "multi-mod",
        requirementId: "req-parallel-3mod",
        baseSha,
        failurePolicy: "isolate",
        nodes: [
          {
            id: "backend",
            title: "Backend API",
            role: "backend-builder",
            dependsOn: [],
            allowedPaths: ["src/backend/**"],
            estimatedDurationMs: 300,
          },
          {
            id: "frontend",
            title: "Frontend View",
            role: "frontend-builder",
            dependsOn: [],
            allowedPaths: ["src/frontend/**"],
            estimatedDurationMs: 250,
          },
          {
            id: "tests",
            title: "Cross-Module Tests",
            role: "qa-tester",
            dependsOn: ["backend", "frontend"],
            allowedPaths: ["tests/**"],
            joinGate: true,
            estimatedDurationMs: 150,
          },
        ],
      }),
    });
    assert.equal(planResp.status, 201);
    const planned = (await planResp.json()) as CreateParallelPlanResult;
    assert.equal(planned.validation.valid, true);
    assert.equal(planned.overlaps.length, 0);
    assert.deepEqual(planned.criticalPath.criticalPathIds, ["backend", "tests"]);

    // Verify ScopeLockManager mutex contention during parallel execution:
    // Pre-hold a conflicting lock for src/backend/** -> backend defers while frontend executes!
    const lockMgr = new ScopeLockManager(homeDir);
    const held = lockMgr.acquireScopeLock({
      key: "external-backend-hold",
      ownerRunId: "other-run",
      taskId: "other-task",
      paths: ["src/backend/index.mjs"],
      ttlMs: 30_000,
    });
    assert.equal(held.acquired, true);

    const wave1 = await kernel.parallel.step("plan-3-branch", factory.id, {
      taskExecutor: async (ctx) => {
        if (ctx.node.id === "frontend") {
          fs.mkdirSync(path.join(ctx.worktreePath, "src", "frontend"), { recursive: true });
          fs.writeFileSync(
            path.join(ctx.worktreePath, "src", "frontend", "view.mjs"),
            'import { fetchCount } from "../backend/api.mjs";\nexport function renderCount() { return `count=${fetchCount()}`; }\n',
            "utf8"
          );
          return { ok: true };
        }
        return { ok: false, error: "unexpected" };
      },
    });
    assert.deepEqual(wave1.dispatchedTaskIds, ["frontend"]);
    assert.deepEqual(wave1.deferredTaskIds, ["backend"]);
    assert.deepEqual(wave1.completedTaskIds, ["frontend"]);

    // Release external lock -> backend runs, then tests runs in next wave
    lockMgr.releaseOwnerLocks("other-run");
    const runRest = await kernel.parallel.run("plan-3-branch", factory.id, {
      taskExecutor: async (ctx) => {
        if (ctx.node.id === "backend") {
          fs.mkdirSync(path.join(ctx.worktreePath, "src", "backend"), { recursive: true });
          fs.writeFileSync(
            path.join(ctx.worktreePath, "src", "backend", "api.mjs"),
            "export function fetchCount() { return 7; }\n",
            "utf8"
          );
          return { ok: true };
        }
        if (ctx.node.id === "tests") {
          fs.mkdirSync(path.join(ctx.worktreePath, "tests"), { recursive: true });
          fs.writeFileSync(
            path.join(ctx.worktreePath, "tests", "e2e.test.mjs"),
            'import assert from "node:assert/strict";\nimport { renderCount } from "../src/frontend/view.mjs";\nassert.equal(renderCount(), "count=7");\n',
            "utf8"
          );
          return { ok: true };
        }
        return { ok: true };
      },
    });
    assert.equal(runRest.record.status, "ready_to_integrate");
    assert.deepEqual(runRest.completedTaskIds, ["backend", "tests"]);
    assert.equal(lockMgr.listActiveLocks().length, 0, "Runtime mutexes must be released after completion");

    // 1c. Integrate via HTTP POST .../integrate with deterministicChecks
    const intResp = await fetch(
      `${server.url}/api/v1/factories/${factory.id}/parallel/plans/plan-3-branch/integrate`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          deterministicChecks: [
            { name: "e2e-integrated", command: "node tests/e2e.test.mjs", timeoutSec: 30 },
          ],
        }),
      }
    );
    assert.equal(intResp.status, 200);
    const receipt = (await intResp.json()) as IntegrationReceipt;
    assert.equal(receipt.ok, true);
    assert.equal(receipt.status, "passed");
    assert.match(receipt.integrationBranch, /^sf\/integrate\/req-parallel-3mod-/);
    assert.deepEqual(receipt.mergedTaskIds.sort(), ["backend", "frontend", "tests"]);
    assert.equal(receipt.qaResult?.passed, true);

    // 1d. Verify HTTP GET plan & list, MCP tools, CLI commands, and Web UI assets
    const getPlanResp = await fetch(
      `${server.url}/api/v1/factories/${factory.id}/parallel/plans/plan-3-branch`
    );
    assert.equal(getPlanResp.status, 200);
    const fetchedPlan = (await getPlanResp.json()) as ParallelPlanRecord;
    assert.equal(fetchedPlan.status, "integrated");

    const listPlansResp = await fetch(
      `${server.url}/api/v1/factories/${factory.id}/parallel/plans?projectId=multi-mod`
    );
    assert.equal(listPlansResp.status, 200);
    const listPlansJson = (await listPlansResp.json()) as { plans: ParallelPlanRecord[] };
    assert.equal(listPlansJson.plans.length, 2);

    // Global overview includes parallelPlans
    const ovResp = await fetch(`${server.url}/api/v1/global/overview?peers=0`);
    assert.equal(ovResp.status, 200);
    const ovJson = (await ovResp.json()) as { parallelPlans: ParallelPlanRecord[] };
    assert.ok(ovJson.parallelPlans.some((p) => p.plan.planId === "plan-3-branch"));

    // MCP parity
    const mcpToolsList = await handleMcpJsonRpc(kernel, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    const toolNames = new Set(
      ((mcpToolsList?.result as { tools: Array<{ name: string }> }).tools ?? []).map((x) => x.name)
    );
    for (const reqTool of [
      "sf_parallel_plan",
      "sf_parallel_list",
      "sf_parallel_status",
      "sf_parallel_integrate",
      "sf_parallel_rollback",
    ]) {
      assert.ok(toolNames.has(reqTool), `Missing MCP tool ${reqTool}`);
    }

    const mcpStatus = await handleMcpJsonRpc(kernel, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "sf_parallel_status",
        arguments: { factoryId: factory.id, planId: "plan-3-branch" },
      },
    });
    assert.equal(
      (mcpStatus?.result as { structuredContent: ParallelPlanRecord }).structuredContent.status,
      "integrated"
    );

    const mcpPlan = await handleMcpJsonRpc(kernel, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "sf_parallel_plan",
        arguments: {
          factoryId: factory.id,
          planId: "plan-mcp-created",
          projectId: "multi-mod",
          requirementId: "req-mcp",
          nodes: [{ id: "slice-1", dependsOn: [], allowedPaths: ["src/mcp/**"] }],
        },
      },
    });
    assert.equal(
      (mcpPlan?.result as { structuredContent: CreateParallelPlanResult }).structuredContent.plan
        .planId,
      "plan-mcp-created"
    );

    const mcpList = await handleMcpJsonRpc(kernel, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "sf_parallel_list", arguments: { factoryId: factory.id } },
    });
    assert.equal(
      (mcpList?.result as { structuredContent: { count: number } }).structuredContent.count,
      3
    );

    // CLI parity: sf parallel list & status & plan
    const cliEntry = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const cliList = await execSilent({
      command: process.execPath,
      args: [cliEntry, "parallel", "list", "--home", homeDir, "--factory", factory.id],
      mode: "node-hidden",
    });
    assert.equal(cliList.exitCode, 0, cliList.stderr);
    const cliListJson = JSON.parse(cliList.stdout) as { count: number };
    assert.equal(cliListJson.count, 3);

    const cliStatus = await execSilent({
      command: process.execPath,
      args: [cliEntry, "parallel", "status", "plan-3-branch", "--home", homeDir, "--factory", factory.id],
      mode: "node-hidden",
    });
    assert.equal(cliStatus.exitCode, 0, cliStatus.stderr);
    assert.equal((JSON.parse(cliStatus.stdout) as ParallelPlanRecord).status, "integrated");

    const cliPlanNodes = JSON.stringify([
      { id: "cli-task", dependsOn: [], allowedPaths: ["src/cli/**"] },
    ]);
    const cliPlan = await execSilent({
      command: process.execPath,
      args: [
        cliEntry,
        "parallel",
        "plan",
        "--home",
        homeDir,
        "--factory",
        factory.id,
        "--project",
        "multi-mod",
        "--requirement",
        "req-cli",
        "--plan-id",
        "plan-cli-created",
        "--nodes",
        cliPlanNodes,
      ],
      mode: "node-hidden",
    });
    assert.equal(cliPlan.exitCode, 0, cliPlan.stderr);
    assert.equal(
      (JSON.parse(cliPlan.stdout) as CreateParallelPlanResult).plan.planId,
      "plan-cli-created"
    );

    // Web UI assets & layout function
    const [indexHtmlResp, globalJsResp, traceGraphJsResp, traceGraphCssResp, globalCssResp] =
      await Promise.all([
        fetch(`${server.url}/`),
        fetch(`${server.url}/global.js`),
        fetch(`${server.url}/trace-graph.js`),
        fetch(`${server.url}/trace-graph.css`),
        fetch(`${server.url}/global.css`),
      ]);
    assert.equal(indexHtmlResp.status, 200);
    assert.equal(globalJsResp.status, 200);
    assert.equal(traceGraphJsResp.status, 200);
    assert.equal(traceGraphCssResp.status, 200);
    assert.equal(globalCssResp.status, 200);

    const indexHtml = await indexHtmlResp.text();
    const globalJs = await globalJsResp.text();
    const traceGraphJs = await traceGraphJsResp.text();
    const traceGraphCss = await traceGraphCssResp.text();
    assert.ok(indexHtml.includes("global-parallel-section"));
    assert.ok(globalJs.includes("renderParallelDagGraph"));
    assert.ok(traceGraphJs.includes("renderParallelDagGraph"));
    assert.ok(traceGraphCss.includes(".pg-shell"));

    const layout = buildParallelDagLayout(fetchedPlan);
    assert.equal(layout.planId, "plan-3-branch");
    assert.equal(layout.nodes.length, 3);
    assert.equal(layout.mergeGate.status, "passed");
    assert.equal(layout.columns.length, 2);
  });

  it("2. advances parallel plan via AutonomousScheduler using real WorkOrders and handles selective rollback + re-integration", async (t) => {
    const tmp = makeTempDir(t, "sf-v08-gate2-");
    const homeDir = path.join(tmp, "sf-home");
    const repoDir = path.join(tmp, "repo");
    const { baseSha } = await initTempGitRepo(repoDir);

    const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
    const factory = kernel.factories.create({
      id: "sched-parallel",
      preset: "minimal",
      transportMode: "local-only",
      setDefault: true,
    });

    // Configure mock scenario writing src/backend/svc.mjs cleanly
    const scenarioPath = path.join(factory.rootDir, "scenario.json");
    fs.writeFileSync(
      scenarioPath,
      JSON.stringify({
        plan: { summary: "Plan", steps: ["Write"], plannedFiles: ["src/backend/svc.mjs"], risks: [] },
        builds: {
          default: {
            summary: "Built backend svc",
            operations: [
              {
                action: "write",
                path: "src/backend/svc.mjs",
                content: "export function svcOk() { return true; }\n",
              },
            ],
          },
        },
        review: { approved: true, summary: "LGTM", blockers: [], suggestions: [] },
      }),
      "utf8"
    );
    const cfgRaw = fs.readFileSync(factory.configPath, "utf8");
    fs.writeFileSync(
      factory.configPath,
      cfgRaw
        .replace(/runtime:\r?\n/, "runtime:\n  commitMode: commit\n")
        .replace(/kind:\s*mock/, `kind: mock\n    scenarioPath: ${scenarioPath.replace(/\\/g, "/")}`),
      "utf8"
    );

    kernel.projects.upsert(
      {
        id: "rb-app",
        name: "Rollback App",
        repo: repoDir,
        baseBranch: "main",
        riskLevel: "green",
        allowedPaths: ["src/**", "tests/**"],
      },
      factory.id
    );

    // 2a. Verify AutonomousScheduler advances a parallel plan backed by a real green WorkOrder spec
    const backendSpec = writeGreenSpec({
      specsDir: factory.specsDir,
      id: "wo-backend",
      repoDir,
      requirementId: "req-sched-par",
      allowedPaths: ["src/backend/**"],
    });
    await kernel.parallel.plan({
      planId: "plan-sched-wo",
      factoryId: factory.id,
      projectId: "rb-app",
      requirementId: "req-sched-par",
      baseSha,
      nodes: [
        {
          id: "backend-wo",
          specId: "wo-backend",
          specPath: backendSpec,
          dependsOn: [],
          allowedPaths: ["src/backend/**"],
        },
      ],
    });

    const scheduler = new AutonomousScheduler({ kernel, maxConcurrentRuns: 2 });
    const tickSummary = await scheduler.tickOnce({ waitForInFlight: true });
    assert.ok(
      tickSummary.dispatched.some((d) => d.kind === "parallel_task" && d.planId === "plan-sched-wo")
    );
    const afterTick = kernel.parallel.get("plan-sched-wo", factory.id);
    assert.equal(afterTick.status, "ready_to_integrate");
    assert.equal(afterTick.tasks["backend-wo"]?.status, "passed");
    assert.ok(afterTick.tasks["backend-wo"]?.sessionId);
    assert.ok(afterTick.tasks["backend-wo"]?.commitSha);

    // 2b. Selective rollback + sibling preservation + re-integration pass
    await kernel.parallel.plan({
      planId: "plan-rollback-e2e",
      factoryId: factory.id,
      projectId: "rb-app",
      requirementId: "req-rb-e2e",
      baseSha,
      nodes: [
        { id: "backend", dependsOn: [], allowedPaths: ["src/backend/**"] },
        { id: "frontend", dependsOn: [], allowedPaths: ["src/frontend/**"] },
        { id: "frontend-e2e", dependsOn: ["frontend"], allowedPaths: ["tests/**"] },
      ],
    });

    await kernel.parallel.run("plan-rollback-e2e", factory.id, {
      taskExecutor: async (ctx) => {
        if (ctx.node.id === "backend") {
          fs.mkdirSync(path.join(ctx.worktreePath, "src", "backend"), { recursive: true });
          fs.writeFileSync(
            path.join(ctx.worktreePath, "src", "backend", "health.mjs"),
            "export const BACKEND_OK = true;\n",
            "utf8"
          );
        } else if (ctx.node.id === "frontend") {
          fs.mkdirSync(path.join(ctx.worktreePath, "src", "frontend"), { recursive: true });
          fs.writeFileSync(
            path.join(ctx.worktreePath, "src", "frontend", "status.mjs"),
            "export function uiStatus() { return 'broken'; }\n",
            "utf8"
          );
        } else if (ctx.node.id === "frontend-e2e") {
          fs.mkdirSync(path.join(ctx.worktreePath, "tests"), { recursive: true });
          fs.writeFileSync(
            path.join(ctx.worktreePath, "tests", "ui.test.mjs"),
            'import assert from "node:assert/strict";\nimport { uiStatus } from "../src/frontend/status.mjs";\nassert.equal(uiStatus(), "healthy");\n',
            "utf8"
          );
        }
        return { ok: true };
      },
    });

    const initialInt = await kernel.parallel.integrate("plan-rollback-e2e", factory.id, {
      deterministicChecks: [
        { name: "ui-contract", command: "node tests/ui.test.mjs", timeoutSec: 30 },
      ],
    });
    assert.equal(initialInt.ok, false);
    assert.equal(initialInt.status, "qa_failed");

    const rb = await kernel.parallel.rollback("plan-rollback-e2e", "frontend", factory.id);
    assert.equal(rb.ok, true);
    assert.deepEqual(rb.rolledBackTaskIds, ["frontend", "frontend-e2e"]);
    assert.deepEqual(rb.preservedTaskIds, ["backend"]);
    assert.equal(rb.record.status, "rolled_back");
    assert.equal(rb.record.tasks["backend"]?.status, "passed");
    assert.equal(rb.record.tasks["frontend"]?.status, "rolled_back");
    assert.equal(rb.record.tasks["frontend-e2e"]?.status, "rolled_back");

    // Verify integration worktree keeps backend and drops frontend/frontend-e2e
    assert.equal(
      fs.existsSync(path.join(initialInt.integrationWorktree, "src", "backend", "health.mjs")),
      true
    );
    assert.equal(
      fs.existsSync(path.join(initialInt.integrationWorktree, "src", "frontend", "status.mjs")),
      false
    );
    assert.equal(
      fs.existsSync(path.join(initialInt.integrationWorktree, "tests", "ui.test.mjs")),
      false
    );

    // Sibling worktrees are preserved
    const feWorktree = rb.record.tasks["frontend"]?.worktreePath!;
    const beWorktree = rb.record.tasks["backend"]?.worktreePath!;
    assert.equal(fs.existsSync(beWorktree), true);
    assert.equal(fs.existsSync(feWorktree), true);

    // Verify layout includes rollback timeline
    const rbLayout = buildParallelDagLayout(rb.record);
    assert.equal(rbLayout.timeline.length, 1);
    assert.equal(rbLayout.timeline[0]?.kind, "rollback");

    // Fix frontend in preserved worktree and retry rolled-back tasks
    fs.writeFileSync(
      path.join(feWorktree, "src", "frontend", "status.mjs"),
      "export function uiStatus() { return 'healthy'; }\n",
      "utf8"
    );
    const fixedSha = await commitWorktree(feWorktree, "fix(frontend): healthy status", {
      silentExecMode: "node-hidden",
    });
    assert.ok(fixedSha);

    // Re-run only rolled-back tasks cleanly
    await kernel.parallel.run("plan-rollback-e2e", factory.id, {
      retryFailedOrRolledBack: true,
      taskExecutor: async (ctx) => ({
        ok: true,
        commitSha: ctx.node.id === "frontend" ? fixedSha : ctx.task.commitSha,
      }),
    });

    const reintegrated = await kernel.parallel.integrate("plan-rollback-e2e", factory.id, {
      deterministicChecks: [
        { name: "ui-contract", command: "node tests/ui.test.mjs", timeoutSec: 30 },
      ],
    });
    assert.equal(reintegrated.ok, true);
    assert.equal(reintegrated.status, "passed");
    assert.deepEqual(reintegrated.mergedTaskIds.sort(), ["backend", "frontend", "frontend-e2e"]);
  });

  it("3. routes escalate_human merge conflicts to ExceptionCenter & QuietNotifier and blocks bypass or scheduler auto-merge", async (t) => {
    const tmp = makeTempDir(t, "sf-v08-gate3-");
    const homeDir = path.join(tmp, "sf-home");
    const repoDir = path.join(tmp, "repo");
    const { baseSha } = await initTempGitRepo(repoDir);

    const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
    const factory = kernel.factories.create({
      id: "conflict-factory",
      preset: "minimal",
      transportMode: "local-only",
      setDefault: true,
    });
    fs.writeFileSync(factory.configPath,
      fs.readFileSync(factory.configPath, "utf8").replace(/runtime:\r?\n/, "runtime:\n  commitMode: commit\n"));
    kernel.projects.upsert(
      {
        id: "sec-app",
        name: "Security App",
        repo: repoDir,
        baseBranch: "main",
        riskLevel: "green",
      },
      factory.id
    );

    const server = await startFactoryServer({
      kernel,
      homeDir,
      host: "127.0.0.1",
      port: 0,
      writeDescriptor: false,
      enableAutonomy: false,
    });
    t.after(async () => {
      await server.close();
    });

    await kernel.parallel.plan({
      planId: "plan-escalate-human",
      factoryId: factory.id,
      projectId: "sec-app",
      requirementId: "req-ci-conflict",
      baseSha,
      overlapPolicy: "shared_lock",
      nodes: [
        {
          id: "ci-left",
          dependsOn: [],
          allowedPaths: [".github/workflows/**"],
          riskLevel: "yellow",
        },
        {
          id: "ci-right",
          dependsOn: [],
          allowedPaths: [".github/workflows/**"],
          riskLevel: "yellow",
        },
      ],
    });

    await kernel.parallel.run("plan-escalate-human", factory.id, {
      taskExecutor: async (ctx) => {
        const file = path.join(ctx.worktreePath, ".github", "workflows", "ci.yml");
        fs.writeFileSync(
          file,
          ctx.node.id === "ci-left"
            ? "name: CI\non: [push]\njobs:\n  test:\n    runs-on: windows-latest\n"
            : "name: CI\non: [pull_request]\njobs:\n  test:\n    runs-on: macos-latest\n",
          "utf8"
        );
        return { ok: true };
      },
    });

    const intResp = await fetch(
      `${server.url}/api/v1/factories/${factory.id}/parallel/plans/plan-escalate-human/integrate`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${server.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          forbiddenPaths: [".github/workflows/**"],
        }),
      }
    );
    assert.equal(intResp.status, 200);
    const receipt = (await intResp.json()) as IntegrationReceipt;
    assert.equal(receipt.ok, false);
    assert.equal(receipt.status, "conflict");
    assert.ok(receipt.conflict);
    assert.equal(receipt.conflict.classification, "escalate_human");
    assert.equal(receipt.conflict.requiresHumanDecision, true);
    assert.equal(receipt.conflict.abortedCleanly, true);
    assert.deepEqual(receipt.conflict.conflictingFiles, [".github/workflows/ci.yml"]);

    const persisted = kernel.parallel.get("plan-escalate-human", factory.id);
    assert.equal(persisted.status, "conflict_escalated");

    // Routed to ExceptionCenter as approval_required (cannot be bypassed!)
    const exceptions = kernel.exceptions.list({ factoryId: factory.id });
    const conflictExc = exceptions.find(
      (e) =>
        e.category === "approval_required" &&
        e.metadata?.kind === "parallel_merge_conflict" &&
        e.metadata?.planId === "plan-escalate-human"
    );
    assert.ok(conflictExc, "escalate_human conflict must surface in ExceptionCenter");
    assert.equal(conflictExc.severity, "critical");

    await assert.rejects(
      () => resolveKernelException(kernel, conflictExc.id, "approve"),
      /Cannot bypass human approval/
    );

    // QuietNotifier recorded human_intervention_required notification
    const notifs = kernel.notifications.list({
      factoryId: factory.id,
      category: "human_intervention_required",
    });
    assert.ok(
      notifs.some((n) => n.metadata?.planId === "plan-escalate-human"),
      "QuietNotifier must emit human_intervention_required for escalate_human conflict"
    );

    // AutonomousScheduler must never advance or auto-merge conflict_escalated plans
    const scheduler = new AutonomousScheduler({ kernel, maxConcurrentRuns: 4 });
    const tick = await scheduler.tickOnce({ waitForInFlight: true });
    assert.equal(
      tick.dispatched.some((d) => d.planId === "plan-escalate-human"),
      false
    );

    // Re-calling HTTP integrate without human resolution / rollback is rejected with 409
    const retryIntResp = await fetch(
      `${server.url}/api/v1/factories/${factory.id}/parallel/plans/plan-escalate-human/integrate`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${server.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({}),
      }
    );
    assert.equal(retryIntResp.status, 409);

    // Layout flags merge gate as conflict_escalated
    const escLayout = buildParallelDagLayout(persisted);
    assert.equal(escLayout.mergeGate.status, "conflict_escalated");
    assert.equal(escLayout.mergeGate.requiresHumanDecision, true);
  });
});
