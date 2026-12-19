import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { loadFactoryConfig, loadWorkOrder } from "../src/config/loader.js";
import { loadRunState } from "../src/engine/gate.js";
import { runWorkOrder, verifyRevision } from "../src/engine/orchestrator.js";
import { runSnapshot } from "../src/engine/snapshot.js";
import { readTrace } from "../src/trace/store.js";

function fixture(t: TestContext, native = true) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-parity-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(homeDir, "repo");
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: repo, encoding: "utf8", windowsHide: true, timeout: 10000,
  }).trim();
  git("init", "-q", "-b", "main");
  function commit(value: string) {
    fs.writeFileSync(path.join(repo, "change.txt"), value);
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-qm", value);
    return git("rev-parse", "HEAD");
  }
  const baseSha = commit("base");
  const headSha = commit("candidate");
  const configPath = path.join(homeDir, "factory.json");
  const specPath = path.join(homeDir, "order.json");
  const role = { primary: "mock" };
  fs.writeFileSync(configPath, JSON.stringify({
    apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: "demo" },
    runtime: { silentExecMode: "pythonw", runsDir: "./runs", commitMode: "verify-only" },
    providers: { mock: { kind: "mock" } }, roles: { planner: role, builder: role, reviewer: role },
  }));
  fs.writeFileSync(specPath, JSON.stringify({
    apiVersion: "software-factory/v1", kind: "WorkOrder", target: { repo, baseBranch: "main" },
    metadata: { id: "order", title: "Parity", riskLevel: "green" },
    execution: native ? { mode: "native" } : undefined,
    intent: { goal: "Verify change", requirements: ["Check file"] },
    scope: { allowedPaths: ["change.txt"] }, gates: { review: { enabled: true, requireApprove: true } },
  }));
  const opts = { homeDir, configPath, specPath, runId: "parity" };
  return { opts, baseSha, headSha, dir: path.join(homeDir, "runs", opts.runId) };
}

test("pinned verification records factory management even when the order requests native", async t => {
  const { opts, baseSha, headSha, dir } = fixture(t);
  const receipt = await verifyRevision({ ...opts, baseSha, headSha, unitId: "part" });
  assert.equal(receipt.status, "passed", receipt.nextAction);
  assert.deepEqual(receipt.execution, { requested: "native", effective: "managed", reason: "revision_verification" });
  assert.deepEqual(loadRunState(dir).execution, receipt.execution);
  const events = readTrace(dir).events;
  assert.equal(events.find(e => e.type === "execution.selected")?.reason, "revision_verification");
  assert.ok(!events.some(e => e.stage === "build"));
});

test("snapshots detect a forged native selection and accept legacy implicit managed runs", async t => {
  const { opts, dir } = fixture(t, false);
  const receipt = await runWorkOrder({ ...opts, dryRunPlanOnly: true });
  assert.equal(receipt.wait?.reason, "dry_run_plan_only");
  const state = loadRunState(dir);
  const spec = loadWorkOrder(opts.specPath);
  const config = loadFactoryConfig(opts.configPath, { homeDir: opts.homeDir });
  const snapshot = () => runSnapshot(state, spec, config);
  assert.equal(snapshot(), state.inputDigest);
  delete state.execution;
  assert.equal(snapshot(), state.inputDigest);
  state.execution = { requested: "native", effective: "native", reason: "explicit_native" };
  assert.notEqual(snapshot(), state.inputDigest);
});
