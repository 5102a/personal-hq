import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  IntegrationCoordinator,
  cleanupIntegrationWorktree,
  integrateBranches,
  mergeBranchIntoIntegration,
  prepareIntegrationWorktree,
  rollbackBranch,
  type IntegrationBranchTask,
} from "../src/parallel/integrator.js";
import { commitWorktree, createWorktree, inspectRepo } from "../src/workspace/git-worktree.js";

function runGitSync(args: string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    windowsHide: true,
    encoding: "utf8",
  }).trim();
}

function setupTempGitRepo(prefix = "sf-integrator-"): {
  rootDir: string;
  repoDir: string;
  worktreesDir: string;
  integrationRootDir: string;
  baseSha: string;
} {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repoDir = path.join(rootDir, "repo");
  const worktreesDir = path.join(rootDir, "worktrees");
  const integrationRootDir = path.join(rootDir, "integration");

  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(worktreesDir, { recursive: true });
  fs.mkdirSync(integrationRootDir, { recursive: true });

  runGitSync(["init", "-b", "main"], repoDir);
  runGitSync(["config", "user.name", "Test Integrator"], repoDir);
  runGitSync(["config", "user.email", "integrator@example.com"], repoDir);

  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "tests"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, ".github", "workflows"), { recursive: true });

  fs.writeFileSync(path.join(repoDir, "README.md"), "# Parallel Repo\n", "utf8");
  fs.writeFileSync(
    path.join(repoDir, "src", "shared.ts"),
    "export const VERSION = 1;\nexport const MODE = 'base';\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(repoDir, ".github", "workflows", "ci.yml"),
    "name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n",
    "utf8"
  );

  runGitSync(["add", "-A"], repoDir);
  runGitSync(["commit", "-m", "initial base commit"], repoDir);
  const baseSha = runGitSync(["rev-parse", "HEAD"], repoDir);

  return { rootDir, repoDir, worktreesDir, integrationRootDir, baseSha };
}

async function createFeatureBranchWorktree(params: {
  repoDir: string;
  worktreesDir: string;
  baseSha: string;
  taskId: string;
  branch: string;
  files: Record<string, string>;
  dependsOn?: string[];
  riskLevel?: "green" | "yellow" | "red";
  forbiddenPaths?: string[];
}): Promise<IntegrationBranchTask> {
  const wtPath = path.join(params.worktreesDir, params.taskId);
  await createWorktree(params.repoDir, params.baseSha, params.branch, wtPath, {
    silentExecMode: "node-hidden",
  });

  for (const [relPath, content] of Object.entries(params.files)) {
    const absPath = path.join(wtPath, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, "utf8");
  }

  const commitSha = await commitWorktree(wtPath, `feat(${params.taskId}): implement slice`, {
    silentExecMode: "node-hidden",
  });
  assert.ok(commitSha, `Expected commitSha for ${params.taskId}`);

  return {
    taskId: params.taskId,
    specId: `spec-${params.taskId}`,
    branch: params.branch,
    worktreePath: wtPath,
    dependsOn: params.dependsOn,
    status: "passed",
    commitSha,
    riskLevel: params.riskLevel,
    forbiddenPaths: params.forbiddenPaths,
  };
}

describe("Parallel IntegrationCoordinator v0.8", () => {
  it("auto-merges 3 disjoint branches in topological order and passes post-integration QA", async (t) => {
    const env = setupTempGitRepo("sf-int-clean-");
    t.after(() => {
      fs.rmSync(env.rootDir, { recursive: true, force: true });
    });

    const backendTask = await createFeatureBranchWorktree({
      repoDir: env.repoDir,
      worktreesDir: env.worktreesDir,
      baseSha: env.baseSha,
      taskId: "backend",
      branch: "sf/task/backend",
      files: {
        "src/backend.mjs": "export function getValue() { return 42; }\n",
      },
    });

    const frontendTask = await createFeatureBranchWorktree({
      repoDir: env.repoDir,
      worktreesDir: env.worktreesDir,
      baseSha: env.baseSha,
      taskId: "frontend",
      branch: "sf/task/frontend",
      files: {
        "src/frontend.mjs":
          'import { getValue } from "./backend.mjs";\nexport function render() { return `val=${getValue()}`; }\n',
      },
    });

    // Place `tests` first in input array while depending on both `backend` and `frontend`
    // to verify topological ordering merges dependencies before dependents.
    const testsTask = await createFeatureBranchWorktree({
      repoDir: env.repoDir,
      worktreesDir: env.worktreesDir,
      baseSha: env.baseSha,
      taskId: "tests",
      branch: "sf/task/tests",
      dependsOn: ["backend", "frontend"],
      files: {
        "tests/integration.test.mjs":
          'import assert from "node:assert/strict";\nimport { render } from "../src/frontend.mjs";\nassert.equal(render(), "val=42");\n',
      },
    });

    const coordinator = new IntegrationCoordinator({ silentExecMode: "node-hidden" });
    let observedChangedFiles: string[] = [];

    const receipt = await coordinator.integrateBranches({
      repoPath: env.repoDir,
      baseSha: env.baseSha,
      requirementId: "req/parallel-3-branch",
      integrationRootDir: env.integrationRootDir,
      tasks: [testsTask, frontendTask, backendTask],
      deterministicChecks: [
        {
          name: "integrated-smoke",
          command: "node tests/integration.test.mjs",
          timeoutSec: 30,
        },
      ],
      reviewHook: async (ctx) => {
        observedChangedFiles = ctx.changedFiles;
        return {
          approved: ctx.mergedTaskIds.length === 3,
          summary: "Independent review confirmed integrated tree",
        };
      },
      qaRunner: async (ctx) => {
        const renderedExists = fs.existsSync(path.join(ctx.integrationWorktree, "src", "frontend.mjs"));
        return {
          passed: renderedExists && ctx.mergedTaskIds.length === 3,
          summary: "Combined integration QA passed",
        };
      },
    });

    assert.equal(receipt.ok, true);
    assert.equal(receipt.status, "passed");
    assert.match(receipt.integrationBranch, /^sf\/integrate\/req-parallel-3-branch-/);
    assert.ok(fs.existsSync(receipt.integrationWorktree));
    assert.deepEqual(receipt.mergedTaskIds, ["frontend", "backend", "tests"]);
    assert.deepEqual(receipt.rolledBackTaskIds, []);
    assert.equal(receipt.qaResult?.passed, true);
    assert.equal(receipt.qaResult?.review?.approved, true);
    assert.deepEqual(observedChangedFiles, [
      "src/backend.mjs",
      "src/frontend.mjs",
      "tests/integration.test.mjs",
    ]);

    const cleaned = await coordinator.cleanupIntegrationWorktree({
      repoPath: env.repoDir,
      integrationWorktree: receipt.integrationWorktree,
      deleteBranch: true,
    });
    assert.equal(cleaned.removedWorktree, true);
    assert.equal(cleaned.deletedBranch, true);
    assert.equal(fs.existsSync(receipt.integrationWorktree), false);
  });

  it("reports qa_failed when post-integration QA fails", async (t) => {
    const env = setupTempGitRepo("sf-int-qafail-");
    t.after(() => {
      fs.rmSync(env.rootDir, { recursive: true, force: true });
    });

    const taskA = await createFeatureBranchWorktree({
      repoDir: env.repoDir,
      worktreesDir: env.worktreesDir,
      baseSha: env.baseSha,
      taskId: "api",
      branch: "sf/task/api",
      files: { "src/api.mjs": "export const ok = true;\n" },
    });

    const receipt = await integrateBranches({
      repoPath: env.repoDir,
      baseSha: env.baseSha,
      requirementId: "req-qa-fail",
      integrationRootDir: env.integrationRootDir,
      tasks: [taskA],
      qaRunner: async () => ({
        passed: false,
        summary: "Cross-branch integration contract failed",
      }),
      silentExecMode: "node-hidden",
    });

    assert.equal(receipt.ok, false);
    assert.equal(receipt.status, "qa_failed");
    assert.deepEqual(receipt.mergedTaskIds, ["api"]);
    assert.equal(receipt.qaResult?.passed, false);
  });

  it("detects merge conflicts, cleanly aborts merge, and classifies mechanical vs escalate_human", async (t) => {
    const env = setupTempGitRepo("sf-int-conflict-");
    t.after(() => {
      fs.rmSync(env.rootDir, { recursive: true, force: true });
    });

    // 1) Mechanical conflict: two branches edit the same lines of src/shared.ts
    const branchA = await createFeatureBranchWorktree({
      repoDir: env.repoDir,
      worktreesDir: env.worktreesDir,
      baseSha: env.baseSha,
      taskId: "slice-a",
      branch: "sf/task/slice-a",
      files: {
        "src/shared.ts": "export const VERSION = 2;\nexport const MODE = 'alpha';\n",
      },
      riskLevel: "green",
    });

    const branchB = await createFeatureBranchWorktree({
      repoDir: env.repoDir,
      worktreesDir: env.worktreesDir,
      baseSha: env.baseSha,
      taskId: "slice-b",
      branch: "sf/task/slice-b",
      files: {
        "src/shared.ts": "export const VERSION = 3;\nexport const MODE = 'beta';\n",
      },
      riskLevel: "green",
    });

    const mechReceipt = await integrateBranches({
      repoPath: env.repoDir,
      baseSha: env.baseSha,
      requirementId: "req-conflict-mech",
      integrationRootDir: env.integrationRootDir,
      tasks: [branchA, branchB],
      silentExecMode: "node-hidden",
    });

    assert.equal(mechReceipt.ok, false);
    assert.equal(mechReceipt.status, "conflict");
    assert.deepEqual(mechReceipt.mergedTaskIds, ["slice-a"]);
    assert.ok(mechReceipt.conflict);
    assert.equal(mechReceipt.conflict.taskId, "slice-b");
    assert.deepEqual(mechReceipt.conflict.conflictingFiles, ["src/shared.ts"]);
    assert.equal(mechReceipt.conflict.classification, "mechanical_resolvable");
    assert.equal(mechReceipt.conflict.requiresHumanDecision, false);
    assert.equal(mechReceipt.conflict.abortedCleanly, true);

    // Ensure integration worktree was left completely clean (no MERGE_HEAD, no dirty files)
    const afterMechInspect = await inspectRepo(mechReceipt.integrationWorktree, {
      silentExecMode: "node-hidden",
    });
    assert.equal(afterMechInspect.isDirty, false);
    assert.throws(() =>
      runGitSync(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], mechReceipt.integrationWorktree)
    );

    // 2) High-risk / forbidden path conflict: two branches edit .github/workflows/ci.yml
    const ciBranchA = await createFeatureBranchWorktree({
      repoDir: env.repoDir,
      worktreesDir: env.worktreesDir,
      baseSha: env.baseSha,
      taskId: "ci-a",
      branch: "sf/task/ci-a",
      files: {
        ".github/workflows/ci.yml": "name: CI\non: [push]\njobs:\n  test:\n    runs-on: windows-latest\n",
      },
    });

    const ciBranchB = await createFeatureBranchWorktree({
      repoDir: env.repoDir,
      worktreesDir: env.worktreesDir,
      baseSha: env.baseSha,
      taskId: "ci-b",
      branch: "sf/task/ci-b",
      files: {
        ".github/workflows/ci.yml": "name: CI\non: [pull_request]\njobs:\n  test:\n    runs-on: macos-latest\n",
      },
    });

    const prepared = await prepareIntegrationWorktree({
      repoPath: env.repoDir,
      baseSha: env.baseSha,
      requirementId: "req-conflict-highrisk",
      integrationRootDir: env.integrationRootDir,
      silentExecMode: "node-hidden",
    });

    const firstMerge = await mergeBranchIntoIntegration({
      integrationWorktree: prepared.integrationWorktree,
      task: ciBranchA,
      silentExecMode: "node-hidden",
    });
    assert.equal(firstMerge.ok, true);

    const secondMerge = await mergeBranchIntoIntegration({
      integrationWorktree: prepared.integrationWorktree,
      task: ciBranchB,
      forbiddenPaths: [".github/workflows/**"],
      silentExecMode: "node-hidden",
    });

    assert.equal(secondMerge.ok, false);
    assert.ok(secondMerge.conflict);
    assert.equal(secondMerge.conflict.classification, "escalate_human");
    assert.equal(secondMerge.conflict.requiresHumanDecision, true);
    assert.deepEqual(secondMerge.conflict.conflictingFiles, [".github/workflows/ci.yml"]);
    assert.deepEqual(secondMerge.conflict.forbiddenMatchedFiles, [".github/workflows/ci.yml"]);
    assert.deepEqual(secondMerge.conflict.highRiskMatchedFiles, [".github/workflows/ci.yml"]);
    assert.equal(secondMerge.conflict.abortedCleanly, true);

    const afterHighRiskInspect = await inspectRepo(prepared.integrationWorktree, {
      silentExecMode: "node-hidden",
    });
    assert.equal(afterHighRiskInspect.isDirty, false);
  });

  it("selectively rolls back failed branch + transitive dependents while preserving sibling worktrees, then re-integrates after fix", async (t) => {
    const env = setupTempGitRepo("sf-int-rollback-");
    t.after(() => {
      fs.rmSync(env.rootDir, { recursive: true, force: true });
    });

    const backendTask = await createFeatureBranchWorktree({
      repoDir: env.repoDir,
      worktreesDir: env.worktreesDir,
      baseSha: env.baseSha,
      taskId: "backend",
      branch: "sf/task/backend",
      files: {
        "src/backend.mjs": "export function apiStatus() { return 'ready'; }\n",
      },
    });

    const frontendTask = await createFeatureBranchWorktree({
      repoDir: env.repoDir,
      worktreesDir: env.worktreesDir,
      baseSha: env.baseSha,
      taskId: "frontend",
      branch: "sf/task/frontend",
      files: {
        "src/frontend.mjs": "export function uiStatus() { return 'broken'; }\n",
      },
    });

    const frontendE2eTask = await createFeatureBranchWorktree({
      repoDir: env.repoDir,
      worktreesDir: env.worktreesDir,
      baseSha: env.baseSha,
      taskId: "frontend-e2e",
      branch: "sf/task/frontend-e2e",
      dependsOn: ["frontend"],
      files: {
        "tests/frontend.test.mjs":
          'import assert from "node:assert/strict";\nimport { uiStatus } from "../src/frontend.mjs";\nassert.equal(uiStatus(), "healthy");\n',
      },
    });

    const allTasks = [backendTask, frontendTask, frontendE2eTask];

    // Initial integration merges all 3 branches, then QA detects failure caused by `frontend`
    const initialReceipt = await integrateBranches({
      repoPath: env.repoDir,
      baseSha: env.baseSha,
      requirementId: "req-selective-rollback",
      integrationRootDir: env.integrationRootDir,
      tasks: allTasks,
      deterministicChecks: [
        {
          name: "frontend-contract",
          command: "node tests/frontend.test.mjs",
          timeoutSec: 30,
        },
      ],
      silentExecMode: "node-hidden",
    });

    assert.equal(initialReceipt.ok, false);
    assert.equal(initialReceipt.status, "qa_failed");
    assert.deepEqual(initialReceipt.mergedTaskIds, ["backend", "frontend", "frontend-e2e"]);

    // Roll back `frontend` -> must also roll back transitive dependent `frontend-e2e`,
    // while keeping `backend` integrated and preserving all sibling worktrees!
    const rollbackRes = await rollbackBranch({
      integrationWorktree: initialReceipt.integrationWorktree,
      baseSha: env.baseSha,
      tasks: allTasks,
      failedTaskId: "frontend",
      preserveWorktrees: true,
      silentExecMode: "node-hidden",
    });

    assert.equal(rollbackRes.ok, true);
    assert.deepEqual(rollbackRes.rolledBackTaskIds, ["frontend", "frontend-e2e"]);
    assert.deepEqual(rollbackRes.preservedTaskIds, ["backend"]);
    assert.notEqual(rollbackRes.newIntegrationHeadSha, env.baseSha);

    // Integration worktree now has ONLY backend changes, not frontend / frontend-e2e
    assert.equal(
      fs.existsSync(path.join(initialReceipt.integrationWorktree, "src", "backend.mjs")),
      true
    );
    assert.equal(
      fs.existsSync(path.join(initialReceipt.integrationWorktree, "src", "frontend.mjs")),
      false
    );
    assert.equal(
      fs.existsSync(path.join(initialReceipt.integrationWorktree, "tests", "frontend.test.mjs")),
      false
    );

    // Sibling worktrees and branches remain completely intact
    assert.equal(fs.existsSync(backendTask.worktreePath!), true);
    assert.equal(fs.existsSync(frontendTask.worktreePath!), true);
    assert.equal(fs.existsSync(frontendE2eTask.worktreePath!), true);

    // Fix the failed `frontend` branch in its preserved worktree and re-integrate all 3
    fs.writeFileSync(
      path.join(frontendTask.worktreePath!, "src", "frontend.mjs"),
      "export function uiStatus() { return 'healthy'; }\n",
      "utf8"
    );
    const fixedSha = await commitWorktree(
      frontendTask.worktreePath!,
      "fix(frontend): return healthy status",
      { silentExecMode: "node-hidden" }
    );
    assert.ok(fixedSha);
    frontendTask.commitSha = fixedSha;
    frontendTask.status = "passed";

    const reintegrated = await integrateBranches({
      repoPath: env.repoDir,
      baseSha: env.baseSha,
      requirementId: "req-selective-rollback-fixed",
      integrationRootDir: env.integrationRootDir,
      tasks: allTasks,
      deterministicChecks: [
        {
          name: "frontend-contract",
          command: "node tests/frontend.test.mjs",
          timeoutSec: 30,
        },
      ],
      silentExecMode: "node-hidden",
    });

    assert.equal(reintegrated.ok, true);
    assert.equal(reintegrated.status, "passed");
    assert.deepEqual(reintegrated.mergedTaskIds, ["backend", "frontend", "frontend-e2e"]);
    assert.equal(
      fs.existsSync(path.join(reintegrated.integrationWorktree, "src", "backend.mjs")),
      true
    );
    assert.equal(
      fs.existsSync(path.join(reintegrated.integrationWorktree, "src", "frontend.mjs")),
      true
    );

    await cleanupIntegrationWorktree({
      repoPath: env.repoDir,
      integrationWorktree: initialReceipt.integrationWorktree,
      deleteBranch: true,
      silentExecMode: "node-hidden",
    });
    await cleanupIntegrationWorktree({
      repoPath: env.repoDir,
      integrationWorktree: reintegrated.integrationWorktree,
      deleteBranch: true,
      silentExecMode: "node-hidden",
    });
  });
});
