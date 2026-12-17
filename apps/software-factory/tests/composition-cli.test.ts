import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createFactoryKernel } from "../src/kernel/kernel.js";

test("flow CLI rejects unscoped or unsafe arguments and retry requires an explicit preview binding", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-flow-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, "home");
  const repo = path.join(root, "repo");
  const env = { ...process.env, HOME: root, SF_HOME: homeDir, GIT_CONFIG_NOSYSTEM: "1" };
  fs.mkdirSync(repo);
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const spawn = (command: string, args: string[]) =>
    spawnSync(command, args, { cwd: repo, windowsHide: true, encoding: "utf8", env, timeout: 20_000 });
  const flow = (args: string[]) => spawn(process.execPath, [cli, "flow", ...args]);
  const scope = { factoryId: "factory", projectId: "sample" };
  const scopeArgs = ["--factory", scope.factoryId, "--project", scope.projectId];
  const call = (...args: string[]) => {
    const result = flow([...args, ...scopeArgs]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes(root));
    return JSON.parse(result.stdout);
  };
  const ref = "project/verify-only@1";
  const params = [ref, "--goal", "verify", "--requirement", "demo"];
  for (const args of [
    ["list"], ["list", ...scopeArgs, "--project", "other"], ["list", ...scopeArgs, "--approve"],
    ["preview", ...params, ...scopeArgs, "--inputs", '{"x":"unsafe value"}'],
    ["start", ...params, ...scopeArgs, "--request-id", "missing-plan"],
    ["retry", "run", ...scopeArgs, "--node", "test", "--execute", "--revision", "1", "--request-id", "missing-digest"],
    ["cancel", "run", ...scopeArgs, "--revision", "1.5", "--request-id", "bad"],
  ]) {
    const result = flow(args);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /INVALID_REQUEST|repeated flow flag/);
    assert.doesNotMatch(result.stderr, /unsafe value/);
  }
  assert.equal(fs.existsSync(path.join(homeDir, "registry.yaml")), false);
  for (const args of [
    ["init", "-b", "main"],
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "fixture"],
  ]) {
    const result = spawn("git", args);
    assert.equal(result.status, 0, result.stderr);
  }
  const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
  const factory = kernel.factories.create({ id: scope.factoryId, preset: "minimal", transportMode: "local-only", setDefault: true });
  kernel.projects.upsert({
    id: scope.projectId, repo, config: {
      apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: scope.projectId, name: "Sample" },
      target: { repo, baseBranch: "main" }, defaults: { riskLevel: "green" },
      requiredGates: { deterministic: [{ name: "unit", command: 'node -e "process.exit(7)"' }] },
    },
  }, scope.factoryId);
  assert.deepEqual(call("list")[0], call("show", ref));
  assert.deepEqual(call("diff", ref, ref).changed, []);
  const plan = call("preview", ...params);
  const candidates = call("recommend", "--goal", "verify", "--requirement", "example");
  assert.equal(candidates[0].ref, ref);
  assert.equal(candidates[0].reviewRequired, true);
  assert.equal(candidates[0].trainingEligible, false);
  assert.deepEqual(call("runs"), []);
  const run = call("start", ...params, "--request-id", "start", "--plan-digest", plan.planDigest);
  const id = run.rootRunId;
  assert.equal(run.status, "ready");
  const resumed = call("resume", id, "--revision", String(run.revision), "--request-id", "resume");
  assert.equal(resumed.nodes[0].attempts.length, 0);
  await kernel.tickScheduler({ waitForInFlight: true });
  const failed = call("status", id);
  assert.equal(failed.status, "failed");
  assert.equal(call("explain", id, "--node", "unit").issues.length, 1);
  const retry = ["retry", id, "--node", "unit"];
  const preview = call(...retry);
  assert.deepEqual(preview.redo, ["unit"]);
  assert.deepEqual(call("status", id), failed);
  const ready = call(...retry, "--execute", "--revision", String(preview.revision),
    "--retry-digest", preview.retryDigest, "--request-id", "retry");
  assert.equal(ready.status, "ready");
  assert.equal(ready.nodes[0].attempts.length, 1);
  assert.equal(call("cancel", id, "--revision", String(ready.revision), "--request-id", "cancel").status, "cancelled");

  const directory = path.join(factory.rootDir, "compositions", "projects", scope.projectId);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "inspect.json"), JSON.stringify({
    apiVersion: "software-factory/v2", kind: "PipelineDefinition", id: "inspect", revision: 1, level: "entry",
    nodes: [{ id: "read", op: "observe", capability: "readback" }],
  }));
  const diagnostic = ["project/inspect@1", "--goal", "inspect", "--requirement", "demo"];
  const inspect = call("preview", ...diagnostic);
  assert.equal(inspect.request.goal, "inspect");
  const pending = call("start", ...diagnostic, "--request-id", "inspect", "--plan-digest", inspect.planDigest);
  assert.equal(pending.status, "waiting_input");
  assert.ok(!Object.values(pending.outcomes).includes("verified"));
});
