import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { AutonomousScheduler, createFactoryKernel, ScopeLockManager, type ProjectConfig } from "../src/kernel/index.js";

async function fixture(t: TestContext, commit = false, session = false) {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sf-compat-")));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const repo = path.join(homeDir, "repo");
  const configPath = path.join(homeDir, "factory.json");
  const projectPath = path.join(homeDir, "projects/sample.json");
  const specPath = path.join(homeDir, "spec.json");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
  fs.mkdirSync(repo);
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "commit", "--allow-empty", "-m", "base");
  const project: ProjectConfig = {
    apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: "sample", name: "App" },
    target: { repo, baseBranch: "main" },
  };
  fs.mkdirSync(path.dirname(projectPath));
  fs.writeFileSync(projectPath, JSON.stringify(project));
  const scenarioPath = path.join(homeDir, "scenario.json");
  fs.writeFileSync(scenarioPath, JSON.stringify({
    builds: { default: { operations: [{ action: "write", path: "src/main.txt", content: "ok" }] } },
  }));
  fs.writeFileSync(configPath, JSON.stringify({
    apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: "demo" },
    runtime: { silentExecMode: "node-hidden", ...(commit ? { commitMode: "commit" } : {}) },
    providers: { mock: { kind: "mock", scenarioPath } },
    roles: { planner: { primary: "mock" }, builder: { primary: "mock" }, reviewer: { primary: "mock" } },
  }));
  const spec = {
    apiVersion: "software-factory/v1", kind: "WorkOrder", project: "sample",
    metadata: { id: "work", title: "Task", requirementId: "feature", riskLevel: "yellow" },
    intent: { goal: "Verify", requirements: ["Check"] }, scope: { allowedPaths: ["src/**"] }, gates: {},
  };
  fs.writeFileSync(specPath, JSON.stringify(spec));
  const restart = () => createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
  const kernel = restart();
  kernel.factories.register({ configPath });
  const planId = "demo-plan";
  const { record } = await kernel.parallel.plan({
    factoryId: "demo", projectId: "sample", requirementId: "feature", planId,
    nodes: [{ id: "task", dependsOn: [], ...(session ? { specId: "work", specPath } : {}) }],
  });
  return { kernel, git, homeDir, repo, planId, project, projectPath, restart, spec, specPath, baseSha: record.baseSha };
}

function edit({ worktreePath }: { worktreePath: string }) {
  fs.writeFileSync(path.join(worktreePath, "result"), "uncommitted");
  return { ok: true };
}

test("default parallel tasks keep uncommitted changes and cannot auto-integrate, integrate or roll back", async t => {
  const { kernel, git, planId, baseSha } = await fixture(t);
  const result = await kernel.parallel.run(planId, "demo", { autoIntegrate: true, taskExecutor: edit });
  const task = result.record.tasks.task!;
  assert.equal(task.status, "passed");
  assert.equal(task.commitSha, undefined);
  assert.equal(result.integration, undefined);
  assert.equal(git(task.worktreePath!, "rev-parse", "HEAD"), baseSha);
  assert.equal(git(task.worktreePath!, "status", "--porcelain"), "?? result");
  await assert.rejects(kernel.parallel.integrate(planId, "demo"), /commitMode/);
  await assert.rejects(kernel.parallel.rollback(planId, "task", "demo"), /commitMode/);
});

test("integration fails closed without QA and the caller cannot replace or omit project checks", async t => {
  const { kernel, repo, planId, project, projectPath } = await fixture(t, true);
  await kernel.parallel.run(planId, "demo", { taskExecutor: edit });
  const empty = await kernel.parallel.integrate(planId, "demo");
  assert.equal(empty.status, "qa_failed");
  assert.equal(empty.qaResult?.passed, false);
  const native = path.join(repo, ".software-factory");
  fs.mkdirSync(native);
  const declaration = path.join(native, "project.yaml");
  fs.writeFileSync(declaration, JSON.stringify({
    ...project, requiredGates: { deterministic: [{ name: "unregistered", command: "node --version" }] },
  }));
  await assert.rejects(kernel.parallel.integrate(planId, "demo"), /Register all required/);
  fs.unlinkSync(declaration);
  project.requiredGates = {
    deterministic: [
      { name: "unit", command: 'node -e "process.exit(1)"' },
      { name: "downstream", command: "node --version", requires: ["unit"] },
    ],
    holdout: [{ name: "independent", type: "command", command: "node --version" }],
  };
  fs.writeFileSync(projectPath, JSON.stringify(project));
  await assert.rejects(kernel.parallel.integrate(planId, "demo", {
    deterministicChecks: [{ name: "unit", command: "node --version" }],
  }), /override/);
  const failed = await kernel.parallel.integrate(planId, "demo", {
    deterministicChecks: [], holdoutChecks: [], qaRunner: () => ({ passed: true }),
  });
  assert.equal(failed.status, "qa_failed");
  assert.deepEqual(failed.qaResult?.checks.map(c => [c.name, c.exitCode]), [
    ["unit", 1], ["downstream", -1], ["independent", 0], ["qa-runner", undefined],
  ]);
});

test("a task renews through multiple TTLs, loses its lease safely and leaves the new owner's lock intact", async t => {
  const { kernel, planId, homeDir } = await fixture(t);
  const locks = new ScopeLockManager(homeDir);
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  const result = await kernel.parallel.step(planId, "demo", {
    prepareWorktrees: false, lockTtlMs: 90,
    taskExecutor: () => {
      for (let i = 0; i < 10; i++) t.mock.timers.tick(30);
      const lock = locks.listActiveLocks()[0]!;
      assert.ok(lock.renewedAtMs >= lock.acquiredAtMs + 270);
      locks.releaseOwnerLocks(lock.ownerRunId);
      assert.equal(locks.acquireScopeLock({ key: lock.key, ownerRunId: "new", taskId: lock.taskId }).acquired, true);
      return { ok: true, commitSha: "stale" };
    },
  });
  const task = result.record.tasks.task!;
  assert.match(task.error!, /Lost parallel task lease/);
  assert.equal(task.commitSha, undefined);
  assert.equal(task.status, "failed");
  assert.equal(locks.listActiveLocks()[0]?.ownerRunId, "new");
});

test("an older step cannot overwrite a concurrent task update", async t => {
  const { kernel, planId, restart } = await fixture(t);
  const other = restart();
  await assert.rejects(kernel.parallel.step(planId, "demo", {
    prepareWorktrees: false, taskExecutor: () => {
      other.parallel.updateTask(planId, "task", { status: "blocked", error: "changed" }, "demo");
      return { ok: true };
    },
  }), /Concurrent/);
  assert.equal(kernel.parallel.get(planId, "demo").tasks.task?.error, "changed");
});

test("a paused v1 session rejoins its plan by the original id, rejecting a stale spec or a mismatched receipt", async t => {
  for (const scenario of ["valid", "stale", "mismatch"]) {
    const { kernel, planId, restart, spec, specPath } = await fixture(t, false, true);
    const paused = await kernel.parallel.step(planId, "demo");
    const original = paused.record.tasks.task!;
    assert.equal(original.status, "blocked", original.error);
    assert.ok(original.wait);
    assert.equal(paused.done, false);
    const sessionId = original.sessionId!;
    const next = restart();
    const resumed = await next.sessions.approve(sessionId, { decision: "approve" });
    assert.equal(resumed.status, "passed", resumed.receipt?.nextAction);
    if (scenario === "stale") {
      fs.writeFileSync(specPath, JSON.stringify({ ...spec, scope: { allowedPaths: ["**"] } }));
    } else if (scenario === "mismatch") {
      const file = path.join(next.factories.get("demo").runsDir, sessionId, "receipt.json");
      fs.writeFileSync(file, JSON.stringify({ ...resumed.receipt, runId: "another" }));
    }
    if (scenario === "valid") {
      const scheduler = new AutonomousScheduler({ kernel: next, maxConcurrentRuns: 1 });
      await scheduler.tickOnce({ waitForInFlight: true });
    } else {
      const advanced = await next.parallel.step(planId, "demo");
      assert.deepEqual(advanced.dispatchedTaskIds, []);
    }
    const task = next.parallel.get(planId, "demo").tasks.task!;
    assert.equal(task.status, scenario === "valid" ? "passed" : "failed", task.error);
    assert.equal(task.sessionId, sessionId);
    assert.deepEqual(next.sessions.list().map(s => s.sessionId), [sessionId]);
  }
});
