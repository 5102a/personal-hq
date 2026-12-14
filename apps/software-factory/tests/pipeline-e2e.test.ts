import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { stringify as stringifyYaml } from "yaml";
import { resumeRun, runWorkOrder } from "../src/engine/orchestrator.js";

function createTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-repo-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, windowsHide: true });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
  fs.writeFileSync(path.join(dir, "README.md"), "# Temp Target Repo\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: dir, windowsHide: true });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: dir, windowsHide: true });
  return dir;
}

function createHoldoutVerifier(factoryDir: string, specId: string): string {
  const holdoutDir = path.join(factoryDir, "holdout", specId);
  fs.mkdirSync(holdoutDir, { recursive: true });
  const script = `import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
// SECRET_HOLDOUT_CANARY_99182
const wt = process.argv[2];
const { greet } = await import(pathToFileURL(path.join(wt, "src", "greet.mjs")).href + "?t=" + Date.now());
assert.equal(greet("Alice"), "Hello, Alice!");
assert.equal(greet("  Bob  "), "Hello, Bob!");
assert.throws(() => greet("   "), /empty|non-empty|name/i);
console.log("HOLDOUT_PASSED");
`;
  const scriptPath = path.join(holdoutDir, "verify.mjs");
  fs.writeFileSync(scriptPath, script, "utf8");
  return holdoutDir;
}

function writeSpecFile(
  factoryDir: string,
  specId: string,
  targetRepo: string,
  overrides: Record<string, unknown> = {}
): string {
  const specObj = {
    apiVersion: "software-factory/v1",
    kind: "WorkOrder",
    metadata: {
      id: specId,
      title: `WorkOrder ${specId}`,
      riskLevel: "green",
      ...(overrides.metadata as Record<string, unknown> | undefined),
    },
    target: {
      repo: targetRepo,
      baseBranch: "main",
      branchPrefix: "factory/",
    },
    intent: {
      goal: "Implement greet(name) with trimming and empty validation.",
      requirements: [
        "Export greet(name) from src/greet.mjs",
        "Add unit test in tests/greet.test.mjs",
      ],
    },
    scope: {
      allowedPaths: ["src/**", "tests/**"],
      forbiddenPaths: [".env*", "package.json", "holdout/**"],
    },
    gates: {
      deterministic: [
        {
          name: "unit-tests",
          command: "node --test tests/greet.test.mjs",
          timeoutSec: 30,
        },
      ],
      holdout: [
        {
          name: "secret-contract",
          type: "command",
          command: 'node "{{holdoutDir}}/verify.mjs" "{{worktree}}"',
          timeoutSec: 30,
          redactOutputOnFailure: true,
        },
      ],
      review: { enabled: true, requireApprove: true },
    },
    limits: {
      maxRepairRounds: 2,
      escalateAfterSameCause: 2,
      stepTimeoutSec: 30,
      maxTotalMinutes: 5,
      ...(overrides.limits as Record<string, unknown> | undefined),
    },
    governance: {
      onYellow: "pause_for_approval",
      onRed: "block",
      autoMergeOnGreen: false,
    },
  };
  const specPath = path.join(factoryDir, "specs", `${specId}.yaml`);
  fs.mkdirSync(path.dirname(specPath), { recursive: true });
  fs.writeFileSync(specPath, stringifyYaml(specObj), "utf8");
  return specPath;
}

describe("Software Factory E2E pipeline", () => {
  it("completes happy path in isolated worktree without leaking holdout to planner/builder", async () => {
    const repoDir = createTempGitRepo();
    const factoryDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-factory-"));
    try {
      const specId = "happy-greet";
      createHoldoutVerifier(factoryDir, specId);
      const specPath = writeSpecFile(factoryDir, specId, repoDir);

      const scenarioPath = path.join(factoryDir, "scenario.json");
      fs.writeFileSync(
        scenarioPath,
        JSON.stringify({
          builds: {
            "1": {
              summary: "Implemented greet and unit test",
              operations: [
                {
                  action: "write",
                  path: "src/greet.mjs",
                  content: `export function greet(name) {
  if (typeof name !== "string" || !name.trim()) throw new Error("empty name");
  return \`Hello, \${name.trim()}!\`;
}\n`,
                },
                {
                  action: "write",
                  path: "tests/greet.test.mjs",
                  content: `import assert from "node:assert/strict";
import { test } from "node:test";
import { greet } from "../src/greet.mjs";
test("greet trims and formats", () => {
  assert.equal(greet("World"), "Hello, World!");
});\n`,
                },
              ],
            },
          },
        }),
        "utf8"
      );

      const ledgerPath = path.join(factoryDir, "ledger.jsonl");
      const configPath = path.join(factoryDir, "factory.yaml");
      fs.writeFileSync(
        configPath,
        stringifyYaml({
          apiVersion: "software-factory/v1",
          kind: "FactoryConfig",
          metadata: { name: "test-factory" },
          runtime: { runsDir: "./runs", ledgerPath, silentExecMode: "node-hidden", commitMode: "commit", worktreesDir: "./trees" },
          providers: {
            mock: { kind: "mock", scenarioPath },
          },
          roles: {
            planner: { primary: "mock" },
            builder: { primary: "mock" },
            reviewer: { primary: "mock" },
          },
          defaults: { cleanupWorktreeOnPass: false },
        }),
        "utf8"
      );

      const receipt = await runWorkOrder({ specPath, configPath });
      assert.equal(receipt.status, "passed");
      assert.equal(receipt.repairRounds, 0);
      assert.ok(receipt.workspace.commitSha);
      assert.equal(receipt.workspace.worktreePath, path.join(factoryDir, "trees", receipt.runId));
      assert.equal(execFileSync("git", ["log", "-1", "--format=%an"], {
        cwd: receipt.workspace.worktreePath, windowsHide: true, encoding: "utf8",
      }).trim(), "Test User");
      assert.deepEqual(receipt.workspace.changedFiles, ["src/greet.mjs", "tests/greet.test.mjs"]);
      assert.equal(receipt.checks.every((c) => c.passed), true);
      assert.equal(receipt.review?.approved, true);

      // Verify holdout isolation: planner & builder prompts must never contain holdout canary, script path, or holdout name
      const promptEntries = fs
        .readFileSync(path.join(factoryDir, "runs", receipt.runId, "logs", "mock-prompts.jsonl"), "utf8")
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line) as { stage: string; prompt: string });

      const plannerAndBuilder = promptEntries
        .filter((e) => e.stage === "plan" || e.stage.startsWith("build"))
        .map((e) => e.prompt)
        .join("\n");
      assert.equal(plannerAndBuilder.includes("SECRET_HOLDOUT_CANARY_99182"), false);
      assert.equal(plannerAndBuilder.includes("verify.mjs"), false);
      assert.equal(plannerAndBuilder.includes("secret-contract"), false);

      // Even independent review never receives holdout source or canary
      const allPrompts = promptEntries.map((e) => e.prompt).join("\n");
      assert.equal(allPrompts.includes("SECRET_HOLDOUT_CANARY_99182"), false);
      assert.equal(allPrompts.includes("verify.mjs"), false);

      // Verify ledger append
      const ledgerLines = fs.readFileSync(ledgerPath, "utf8").trim().split(/\r?\n/);
      assert.equal(ledgerLines.length, 1);
      const ledgerEntry = JSON.parse(ledgerLines[0]!);
      assert.equal(ledgerEntry.status, "passed");
      assert.equal(ledgerEntry.specId, specId);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(factoryDir, { recursive: true, force: true });
    }
  });

  it("self-heals after holdout failure, redacts holdout path, and escalates builder after repeated same-cause failures", async () => {
    const repoDir = createTempGitRepo();
    const factoryDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-factory-esc-"));
    try {
      const specId = "repair-escalate";
      const holdoutDir = createHoldoutVerifier(factoryDir, specId);
      const specPath = writeSpecFile(factoryDir, specId, repoDir, {
        limits: { maxRepairRounds: 2, escalateAfterSameCause: 2 },
      });

      const primaryScenario = path.join(factoryDir, "primary.json");
      fs.writeFileSync(
        primaryScenario,
        JSON.stringify({
          builds: {
            // Rounds 1 and 2 both forget trimming -> identical holdout failure -> triggers escalation to round 3!
            default: {
              summary: "Buggy implementation without trim",
              operations: [
                {
                  action: "write",
                  path: "src/greet.mjs",
                  content: `export function greet(name) {
  if (!name) throw new Error("empty name");
  return \`Hello, \${name}!\`;
}\n`,
                },
                {
                  action: "write",
                  path: "tests/greet.test.mjs",
                  content: `import assert from "node:assert/strict";
import { test } from "node:test";
import { greet } from "../src/greet.mjs";
test("basic", () => { assert.equal(greet("Alice"), "Hello, Alice!"); });\n`,
                },
              ],
            },
          },
        }),
        "utf8"
      );

      const escalatedScenario = path.join(factoryDir, "escalated.json");
      fs.writeFileSync(
        escalatedScenario,
        JSON.stringify({
          builds: {
            "3": {
              summary: "Escalated builder fixed whitespace trim & validation",
              operations: [
                {
                  action: "write",
                  path: "src/greet.mjs",
                  content: `export function greet(name) {
  if (typeof name !== "string" || !name.trim()) throw new Error("empty name");
  return \`Hello, \${name.trim()}!\`;
}\n`,
                },
              ],
            },
          },
        }),
        "utf8"
      );

      const configPath = path.join(factoryDir, "factory.yaml");
      fs.writeFileSync(
        configPath,
        stringifyYaml({
          apiVersion: "software-factory/v1",
          kind: "FactoryConfig",
          metadata: { name: "esc-factory" },
          runtime: { runsDir: "./runs", silentExecMode: "node-hidden" },
          providers: {
            "builder-primary": { kind: "mock", scenarioPath: primaryScenario },
            "builder-escalated": { kind: "mock", scenarioPath: escalatedScenario },
          },
          roles: {
            planner: { primary: "builder-primary" },
            builder: {
              primary: "builder-primary",
              fallback: ["builder-escalated"],
            },
            reviewer: { primary: "builder-escalated" },
          },
        }),
        "utf8"
      );

      const receipt = await runWorkOrder({ specPath, configPath });
      assert.equal(receipt.status, "passed");
      assert.equal(receipt.repairRounds, 2);
      assert.ok(receipt.providersUsed.includes("builder-primary"));
      assert.ok(receipt.providersUsed.includes("builder-escalated"));
      assert.ok(receipt.warnings.some((w) => w.includes("Escalated builder provider")));

      // Verify holdout directory path was redacted from builder feedback
      const promptLog = fs.readFileSync(
        path.join(factoryDir, "runs", receipt.runId, "logs", "mock-prompts.jsonl"),
        "utf8"
      );
      assert.equal(promptLog.replace(/\\/g, "/").includes(holdoutDir.replace(/\\/g, "/")), false);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(factoryDir, { recursive: true, force: true });
    }
  });

  it("hard-blocks scope violation when rogue builder touches forbidden path", async () => {
    const repoDir = createTempGitRepo();
    const factoryDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-factory-scope-"));
    try {
      const specId = "scope-block";
      const specPath = writeSpecFile(factoryDir, specId, repoDir);
      const scenarioPath = path.join(factoryDir, "rogue.json");
      fs.writeFileSync(
        scenarioPath,
        JSON.stringify({
          builds: {
            "1": {
              bypassPreWriteScopeGuard: true,
              operations: [
                { action: "write", path: ".env.secret", content: "LEAK=1\n" },
              ],
            },
          },
        }),
        "utf8"
      );
      const configPath = path.join(factoryDir, "factory.yaml");
      fs.writeFileSync(
        configPath,
        stringifyYaml({
          apiVersion: "software-factory/v1",
          kind: "FactoryConfig",
          metadata: { name: "scope-factory" },
          runtime: { runsDir: "./runs", silentExecMode: "node-hidden" },
          providers: { mock: { kind: "mock", scenarioPath } },
          roles: {
            planner: { primary: "mock" },
            builder: { primary: "mock" },
            reviewer: { primary: "mock" },
          },
        }),
        "utf8"
      );

      const receipt = await runWorkOrder({ specPath, configPath });
      assert.equal(receipt.status, "failed_scope_violation");
      assert.ok(receipt.workspace.scopeViolations.some((v) => v.includes(".env.secret")));
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(factoryDir, { recursive: true, force: true });
    }
  });

  it("enforces the red gate and excludes 30 minutes of approval wait from a 25 minute budget", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const repoDir = createTempGitRepo();
    const factoryDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-factory-gov-"));
    try {
      const configPath = path.join(factoryDir, "factory.yaml");
      const scenarioPath = path.join(factoryDir, "ok.json");
      fs.writeFileSync(
        scenarioPath,
        JSON.stringify({
          builds: {
            "1": {
              operations: [
                {
                  action: "write",
                  path: "src/greet.mjs",
                  content: `export function greet(n){if(!n||!n.trim())throw new Error("empty");return "Hello, "+n.trim()+"!";}\n`,
                },
                {
                  action: "write",
                  path: "tests/greet.test.mjs",
                  content: `import assert from "node:assert/strict";import {test} from "node:test";import {greet} from "../src/greet.mjs";test("ok",()=>assert.equal(greet("A"),"Hello, A!"));\n`,
                },
              ],
            },
          },
        }),
        "utf8"
      );
      fs.writeFileSync(
        configPath,
        stringifyYaml({
          apiVersion: "software-factory/v1",
          kind: "FactoryConfig",
          metadata: { name: "gov-factory" },
          runtime: { runsDir: "./runs", silentExecMode: "node-hidden", commitMode: "commit" },
          providers: { mock: { kind: "mock", scenarioPath } },
          roles: {
            planner: { primary: "mock" },
            builder: { primary: "mock" },
            reviewer: { primary: "mock" },
          },
        }),
        "utf8"
      );

      // Red gate
      const redSpec = writeSpecFile(factoryDir, "red-order", repoDir, {
        metadata: { riskLevel: "red" },
      });
      const redReceipt = await runWorkOrder({ specPath: redSpec, configPath });
      assert.equal(redReceipt.status, "blocked_red_gate");
      assert.equal(fs.existsSync(redReceipt.workspace.worktreePath), false);

      // Yellow gate pause + resume --approve
      createHoldoutVerifier(factoryDir, "yellow-order");
      const yellowSpec = writeSpecFile(factoryDir, "yellow-order", repoDir, {
        metadata: { riskLevel: "yellow" },
        limits: { maxTotalMinutes: 25 },
      });
      const paused = await runWorkOrder({ specPath: yellowSpec, configPath });
      assert.equal(paused.status, "paused_for_approval");
      assert.equal(fs.existsSync(paused.workspace.worktreePath), false);

      const immediate = await runWorkOrder({ specPath: yellowSpec, configPath });
      assert.equal((await resumeRun({ runId: immediate.runId, configPath, approve: true })).status, "passed");

      t.mock.timers.tick(30 * 60_000);
      const resumed = await resumeRun({
        runId: paused.runId,
        configPath,
        approve: true,
      });
      assert.equal(resumed.status, "passed", resumed.nextAction);
      assert.ok(resumed.workspace.commitSha);
      assert.equal(resumed.durationMs, 30 * 60_000);
      assert.equal(resumed.waitingMs, 30 * 60_000);
      assert.equal(resumed.executionMs, 0);

      const slow = await runWorkOrder({
        specPath: yellowSpec, configPath,
        onEvent(type, event) {
          if (type === "stage.changed" && event.stage === "plan") t.mock.timers.tick(15 * 60_000);
        },
      });
      assert.equal(slow.status, "paused_for_approval");
      t.mock.timers.tick(30 * 60_000);
      const overrun = await resumeRun({
        runId: slow.runId, configPath, approve: true,
        onEvent(type, event) {
          if (type === "stage.changed" && event.stage === "build") t.mock.timers.tick(11 * 60_000);
        },
      });
      assert.equal(overrun.status, "failed_error");
      assert.match(overrun.nextAction, /Exceeded maxTotalMinutes/);
      assert.equal(overrun.workspace.commitSha, null);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(factoryDir, { recursive: true, force: true });
    }
  });
});
