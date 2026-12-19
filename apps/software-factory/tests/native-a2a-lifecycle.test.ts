import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { Worker } from "node:worker_threads";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { AetherA2aAdapter } from "../src/adapters/aether-a2a-adapter.js";
import { adapterFailure } from "../src/adapters/trace.js";
import type { BuildRequest } from "../src/adapters/types.js";

async function scenario(t: TestContext, mode: "abort" | "disconnect", receipt: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-lifecycle-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const recovery = receipt === "recover";
  const privateDir = recovery ? fs.mkdtempSync(path.join(os.tmpdir(), "sf-hub-")) : dir;
  if (recovery) t.after(() => fs.rmSync(privateDir, { recursive: true, force: true }));
  const runId = path.basename(dir);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ runId, factoryId: "factory" }));
  const controller = new AbortController();
  const events: { state: string; taskId?: string }[] = [];
  const methods: string[] = [];
  const taskId = "private-task";
  let endpoint = "endpoint";
  const server = http.createServer(async (req, res) => {
    if (req.url === "/health") {
      res.end(JSON.stringify({ ok: true, endpoint_id: endpoint }));
      return;
    }
    let body = "";
    for await (const part of req) body += part;
    const { method, params, id } = JSON.parse(body);
    methods.push(method);
    assert.equal(req.url, recovery ? "/a2a/local/worker/rpc" : "/a2a/peers/peer/worker/rpc");
    if (method === "message/stream") {
      if (receipt === "anonymous-completion") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { status: { state: "completed" } } }));
        return;
      }
      if (receipt === "success" || receipt === "anonymous-cancel") {
        const result = receipt === "success"
          ? { id: taskId, status: { state: "completed" }, metadata: { detail: "private-detail" } }
          : { status: { state: "canceled" } };
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const result = { kind: "status-update", taskId: receipt === "no-id" ? undefined : taskId, status: {
        state: "working", message: { parts: [{ kind: "text", text: "started" }] },
      } };
      res.write("data: " + JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n\n");
      if (mode === "disconnect") res.end();
      return;
    }
    assert.deepEqual(params, { id: taskId });
    res.setHeader("Content-Type", "application/json");
    if (receipt === "timeout" && method === "tasks/cancel") return;
    if (receipt === "unsupported") {
      res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "private-detail" } }));
      return;
    }
    const lookup = method === "tasks/get";
    const result = {
      id: lookup && receipt === "mismatch" ? "different" : taskId,
      status: { state: recovery ? "working" : lookup && !["mismatch", "timeout"].includes(receipt) ? receipt : "canceled" },
    };
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const descriptorPath = path.join(privateDir, "hub.json");
  fs.writeFileSync(descriptorPath, JSON.stringify({
    base_url: "http://127.0.0.1:" + address.port, auth_token: "fixture", endpoint_id: "endpoint",
  }));
  const adapter = new AetherA2aAdapter("agent", {
    kind: "aether-a2a", agentId: "worker", peer: recovery ? undefined : "peer", remoteMode: "native", timeoutSec: 3,
  }, { descriptorPath });
  const runtime = {
    runId, runDir: dir, worktreePath: dir, logsDir: dir, silentExecMode: "pythonw" as const,
    signal: controller.signal,
    onOutput: () => { if (mode === "abort") controller.abort(); },
    onNativeStatus: (event: typeof events[number]) => events.push(event),
  };
  const request: BuildRequest = {
    runtime, providerId: "agent", round: 1, contextSnippets: [],
    specView: {
      id: "order", title: "Synthetic", riskLevel: "green", deterministicCheckNames: [],
      intent: { goal: "Test", requirements: [], nonGoals: [] },
      scope: { allowedPaths: ["*.txt"], forbiddenPaths: [] },
    },
    plan: { summary: "", steps: [], plannedFiles: [], risks: [], providerId: "agent", createdAt: new Date().toISOString() },
  };
  if (receipt === "success") {
    const outcome = await adapter.harness.submitGoal(request);
    assert.doesNotMatch(fs.readFileSync(outcome.rawLogPath!, "utf8"), /private-/);
    assert.deepEqual(methods, ["message/stream"]);
    return events.map(e => e.state);
  }
  await assert.rejects(adapter.harness.submitGoal(request), error => {
    assert.doesNotMatch(String(error), /private-/);
    assert.equal(adapterFailure(error)?.retrySafe, false);
    assert.equal(adapterFailure(error)?.reason, ["canceled", "timeout"].includes(receipt) ? "provider_cancelled"
      : receipt === "failed" ? "provider_failed" : "provider_unconfirmed");
    return true;
  });
  if (receipt === "no-id" || receipt.startsWith("anonymous-")) {
    assert.deepEqual(methods, ["message/stream"]);
    assert.deepEqual(events, [{ state: "unconfirmed" }]);
    return events.map(e => e.state);
  }
  assert.deepEqual(methods, mode === "abort" ? ["message/stream", "tasks/cancel", "tasks/get"]
    : ["message/stream", "tasks/get"]);
  if (recovery) {
    const input = { runId, taskId: events[0]?.taskId, agentId: "worker", hub: { descriptorPath } };
    // A fresh isolate has no access to the adapter, in-memory task ID or previous claims.
    const recover = (changes = {}) => new Promise<{ state: string; hostState?: string; cancelRequested: boolean }>((resolve, reject) => {
      const worker = new Worker(`
        const { parentPort, workerData } = require("node:worker_threads");
        import(workerData.url).then(async m => parentPort.postMessage(await m.recoverAetherTask(workerData.input)));
      `, { eval: true, workerData: {
        input: { ...input, ...changes }, url: new URL("../src/aether/task-recovery.js", import.meta.url).href,
      } });
      worker.once("message", resolve);
      worker.once("error", reject);
    });
    const before = methods.length;
    for (const mismatch of [{ runId: "other" }, { agentId: "other" }, { peer: "other" }]) {
      const unknown = await recover({ ...mismatch, action: "cancel" });
      assert.equal(unknown.state, "unconfirmed");
      assert.equal(unknown.cancelRequested, false);
    }
    endpoint = "changed";
    const stale = await recover({ action: "cancel" });
    assert.equal(stale.state, "unconfirmed");
    assert.equal(stale.cancelRequested, false);
    endpoint = "endpoint";
    assert.equal(methods.length, before);
    assert.equal((await recover()).hostState, "working");
    assert.deepEqual(methods.slice(before), ["tasks/get"]);
    const attempts = await Promise.all([recover({ action: "cancel" }), recover({ action: "cancel" })]);
    assert.equal(attempts.filter(x => x.cancelRequested).length, mode === "abort" ? 0 : 1);
    assert.equal(methods.filter(method => method === "tasks/cancel").length, 1);
    assert.equal(methods.filter(method => method === "message/stream").length, 1);
    assert.equal(methods.at(-1), "tasks/get");
    assert.doesNotMatch(JSON.stringify(attempts), /private-task|fixture/);
    for (const name of fs.readdirSync(privateDir, { recursive: true, encoding: "utf8" })) {
      const file = path.join(privateDir, name);
      if (fs.statSync(file).isFile() && file !== descriptorPath) {
        assert.doesNotMatch(fs.readFileSync(file, "utf8"), /private-task|fixture/);
        if (!file.endsWith(".cancel")) fs.writeFileSync(file, "damaged");
      }
    }
    const after = methods.length;
    assert.equal((await recover({ action: "cancel" })).state, "unconfirmed");
    assert.equal(methods.length, after);
  }
  for (const event of events) assert.match(event.taskId ?? "", /^task:[0-9a-f]{64}$/);
  return events.map(e => e.state);
}

test("abort confirms only a matching canceled readback", async t => {
  assert.deepEqual(await scenario(t, "abort", "canceled"), ["submitted", "cancel_requested", "cancel_confirmed"]);
});

for (const receipt of ["working", "mismatch", "unsupported"]) {
  test("abort stays unconfirmed on " + receipt, async t => {
    assert.deepEqual(await scenario(t, "abort", receipt), ["submitted", "cancel_requested", "unconfirmed"]);
  });
}

test("lost stream reconciles without cancel or resubmit", async t => {
  assert.deepEqual(await scenario(t, "disconnect", "failed"), ["submitted", "failed"]);
});

test("no observed ID cannot be canceled", async t => {
  assert.deepEqual(await scenario(t, "abort", "no-id"), ["unconfirmed"]);
});

test("a lost cancellation reply still gets a bounded independent readback", { timeout: 6000 }, async t => {
  assert.deepEqual(await scenario(t, "abort", "timeout"), ["submitted", "cancel_requested", "cancel_confirmed"]);
});

test("completion racing cancellation does not authorize a repeat or assert rollback", async t => {
  assert.deepEqual(await scenario(t, "abort", "completed"), ["submitted", "cancel_requested", "completed"]);
});

test("native completion records only digests of the task and output", async t => {
  assert.deepEqual(await scenario(t, "disconnect", "success"), ["submitted", "completed"]);
});

test("a canceled response without task identity is unconfirmed", async t => {
  assert.deepEqual(await scenario(t, "disconnect", "anonymous-cancel"), ["unconfirmed"]);
});

test("a completed response without task identity cannot certify a native dispatch", async t => {
  assert.deepEqual(await scenario(t, "disconnect", "anonymous-completion"), ["unconfirmed"]);
});

test("isolated recovery binds the original run and route and claims cancellation once", async t => {
  await scenario(t, "disconnect", "recover");
});

test("isolated recovery never repeats an in-flight cancellation", async t => {
  await scenario(t, "abort", "recover");
});
