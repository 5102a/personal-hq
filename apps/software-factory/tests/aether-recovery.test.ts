import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { it, type TestContext } from "node:test";
import { promisify } from "node:util";
import { loadRunState } from "../src/engine/gate.js";
import { resumeRun } from "../src/engine/orchestrator.js";
import { GlobalPoolRuntime } from "../src/runtime/pool-runtime.js";
import { reconcileRun } from "../src/runtime/recovery.js";

async function interruptedPatch(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-ad-recovery-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, windowsHide: true, timeout: 10000 });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base");
  const write = (name: string, value: unknown) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, JSON.stringify(value));
    return file;
  };
  const runId = "ad-interrupted";
  const runDir = path.join(dir, "runs", runId);
  const homeDir = path.join(dir, "home");
  const taskId = "task_01020304050607080900";
  const methods: string[] = [];
  const host = { state: "completed", content: "original" };
  const server = http.createServer(async (req, res) => {
    if (req.url === "/health") {
      res.end(JSON.stringify({ ok: true, endpoint_id: "fixture-hub" }));
      return;
    }
    assert.equal(req.url, "/a2a/local/worker/rpc");
    let body = "";
    for await (const part of req) body += part;
    const { method, id, params } = JSON.parse(body);
    methods.push(method);
    if (method === "message/stream" && methods.length === 1) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const result = { kind: "status-update", taskId, contextId: "ctx", status: { state: "working" }, final: false };
      res.write("data: " + JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n\n");
      return; // The original connection never delivers a final frame.
    }
    if (method !== "tasks/get") {
      res.writeHead(503).end();
      return;
    }
    assert.deepEqual(params, { id: taskId });
    const text = JSON.stringify({
      summary: "Created first.txt", operations: [{ action: "write", path: "first.txt", content: host.content }],
    });
    const result = {
      id: taskId, contextId: "ctx", status: { state: host.state, timestamp: "2026-01-01T00:00:00Z" },
      artifacts: [{ artifactId: "patch", parts: [{ kind: "text", text }] }],
    };
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const descriptorPath = write("hub.json", {
    base_url: "http://127.0.0.1:" + address.port, endpoint_id: "fixture-hub", auth_token: "fixture",
  });
  const configPath = write("factory.yaml", {
    apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: "ad-fixture" },
    runtime: { runsDir: "runs", silentExecMode: "pythonw", commitMode: "verify-only" },
    aetherHub: { descriptorPath },
    providers: {
      worker: { kind: "aether-a2a", agentId: "worker", remoteMode: "patch", timeoutSec: 45 },
      mock: { kind: "mock", scenarioPath: write("review.json", { review: { approved: true } }) },
    },
    roles: { planner: { primary: "mock" }, builder: { primary: "worker" }, reviewer: { primary: "mock" } },
  });
  const holdout = path.join(dir, "holdout", "ad-order");
  fs.mkdirSync(holdout, { recursive: true });
  fs.writeFileSync(path.join(holdout, "verify.cjs"), `
    const text = require("node:fs").readFileSync(require("node:path").join(process.argv[2], "first.txt"), "utf8");
    require("node:assert/strict").equal(text, "original");
  `);
  const specPath = write("order.yaml", {
    apiVersion: "software-factory/v1", kind: "WorkOrder",
    metadata: { id: "ad-order", title: "Recover patch", riskLevel: "green" },
    target: { repo, baseBranch: "main" }, execution: { mode: "native" },
    intent: { goal: "Write first.txt", requirements: ["Write original"] },
    scope: { allowedPaths: ["first.txt"] },
    gates: {
      deterministic: [{ name: "node", command: "node --version" }],
      holdout: [{ name: "verify-content", type: "command", command: 'node verify.cjs "{{worktree}}"' }],
      review: { enabled: true, requireApprove: true },
    },
    limits: { maxRepairRounds: 0, stepTimeoutSec: 45 },
  });
  const opts = { configPath, specPath, runId, homeDir };
  const engine = new URL("../src/engine/orchestrator.js", import.meta.url);
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import {runWorkOrder} from "${engine}";
    import fs from "node:fs";
    setInterval(() => {
      if (!fs.existsSync(process.argv[2])) return;
      const state = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
      if (state.nativeAttempt?.taskRef && state.nativeAttempt.state === "submitted") process.exit(0);
    }, 15);
    const receipt = await runWorkOrder(JSON.parse(process.argv[1]));
    console.error(receipt.status, receipt.nextAction, JSON.parse(fs.readFileSync(process.argv[2], 'utf8')).error);
    process.exit(2);
  `, JSON.stringify(opts), path.join(runDir, "state.json")], { windowsHide: true, timeout: 30000 }).catch(error => { throw new Error(JSON.stringify(methods) + error.stderr); });
  const state = loadRunState(runDir);
  assert.equal(state.status, "running");
  assert.match(state.nativeAttempt?.taskRef ?? "", /^task:[a-f0-9]{64}$/);
  assert.equal(state.nativeAttempt?.state, "submitted");
  assert.deepEqual(methods, ["message/stream"]);
  new GlobalPoolRuntime(homeDir).releaseRunLeases(runId);
  const result = path.join(state.worktreePath, "first.txt");
  const request = { runDir, homeDir };
  const plan = await reconcileRun(request);
  assert.equal(plan.proposedStatus, "waiting_inputs", JSON.stringify(plan));
  assert.ok(plan.canApply && plan.snapshotDigest);
  assert.equal(plan.classification, "native_resume_ready");
  assert.equal(plan.continuation, "patch");
  assert.ok(methods.includes("tasks/get"));
  assert.equal(fs.existsSync(result), false);
  const apply = () => reconcileRun({ ...request, dryRun: false, expectedSnapshot: plan.snapshotDigest });
  const checkDispatch = () => {
    assert.deepEqual(methods.filter(method => method !== "tasks/get"), ["message/stream"]);
    assert.ok(!JSON.stringify([plan, loadRunState(runDir)]).includes(taskId));
  };
  return { opts, result, host, apply, checkDispatch };
}

it("recovers the original completed A2A patch after process loss and verifies it exactly once", async t => {
  const { opts, apply, result, checkDispatch } = await interruptedPatch(t);
  assert.equal((await apply()).applied, true);
  await assert.rejects(apply());
  const receipt = await resumeRun(opts);
  assert.equal(receipt.status, "passed", JSON.stringify([receipt.checks, receipt.review, fs.existsSync(result) && fs.readFileSync(result, "utf8")]));
  assert.equal(receipt.repairRounds, 0);
  assert.equal(fs.readFileSync(result, "utf8"), "original");
  assert.deepEqual(receipt.workspace.changedFiles, ["first.txt"]);
  assert.ok(receipt.checks.some(check => check.layer === "holdout" && check.passed));
  assert.equal(receipt.review?.approved, true);
  await assert.rejects(resumeRun(opts));
  checkDispatch();
});

for (const change of ["replaced artifact", "canceled task"]) {
  it("rejects a stale A2A recovery snapshot after " + change, async t => {
    const { opts, apply, host, result, checkDispatch } = await interruptedPatch(t);
    if (change === "replaced artifact") host.content = "changed";
    else host.state = "canceled";
    await assert.rejects(apply());
    await assert.rejects(resumeRun(opts));
    assert.equal(fs.existsSync(result), false);
    checkDispatch();
  });
}

it("does not apply a late replacement between takeover and resume", async t => {
  const { opts, apply, result, host, checkDispatch } = await interruptedPatch(t);
  await apply();
  host.content = "different";
  await assert.rejects(resumeRun(opts), /checkpoint/i);
  assert.equal(fs.existsSync(result), false);
  checkDispatch();
});
