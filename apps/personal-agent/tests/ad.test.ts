import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { isAdTarget, readAdTask } from "../src/ad.ts";

const target = { agentId: "worker-1", taskId: "task_0123456789abcdefabcd" };
const local = "a".repeat(64);
const remote = "b".repeat(64);
const hub = { endpoint_id: local, base_url: "http://127.0.0.1:41234", auth_token: "f".repeat(48) };

async function descriptor(t: TestContext, data = hub) {
  const dir = await mkdtemp(join(tmpdir(), "pa-ad-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const file = join(dir, "agent-hub.json");
  await writeFile(file, JSON.stringify(data));
  return file;
}

function task(state: string, endpointId = local) {
  return {
    id: target.taskId,
    contextId: "ctx-test",
    status: { state, timestamp: "2026-01-01T00:00:00Z", message: { parts: [{ text: "output" }] } },
    metadata: { agentId: target.agentId, endpointId },
    history: [{ parts: [{ text: "private prompt" }] }],
    artifacts: [{ parts: [{ text: "private artifact" }] }],
  };
}

test("reads only the known local task and reports transport completion without content or approval", async t => {
  const descriptorPath = await descriptor(t);
  const calls: { url: string; init?: RequestInit }[] = [];
  const result = await readAdTask(target, {
    descriptorPath,
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      const { id } = JSON.parse(String(init?.body));
      return Response.json({ jsonrpc: "2.0", id, result: task("completed") });
    },
  });
  assert.deepEqual(result, { state: "completed" });
  assert.equal(calls.length, 1);
  const { url, init } = calls[0]!;
  assert.equal(url, hub.base_url + "/a2a/local/worker-1/rpc");
  assert.equal(init?.method, "POST");
  assert.equal(init?.redirect, "error");
  assert.ok(init?.signal instanceof AbortSignal);
  assert.equal(new Headers(init.headers).get("authorization"), "Bearer " + hub.auth_token);
  const body = JSON.parse(String(init.body));
  assert.ok(typeof body.id === "string" && body.id.length > 0);
  assert.deepEqual(body, { jsonrpc: "2.0", id: body.id, method: "tasks/get", params: { id: target.taskId } });
});

test("pins peer queries to the endpoint through the same loopback Hub, including canceled tasks", async t => {
  const descriptorPath = await descriptor(t);
  const urls: string[] = [];
  const methods: string[] = [];
  const ids = new Set<string>();
  const states = ["submitted", "working", "input-required", "completed", "failed", "canceled"];
  for (const state of states) {
    const result = await readAdTask({ ...target, peer: remote }, {
      descriptorPath,
      fetch: async (url, init) => {
        urls.push(String(url));
        const rpc = JSON.parse(String(init?.body));
        ids.add(rpc.id);
        methods.push(rpc.method);
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: task(state, remote) });
      },
    });
    assert.deepEqual(result, { state });
  }
  assert.equal(ids.size, states.length);
  assert.deepEqual(urls, states.map(() => hub.base_url + "/a2a/peers/" + remote + "/worker-1/rpc"));
  assert.deepEqual(methods, states.map(() => "tasks/get"));
});

test("rejects conflicting, missing and malformed receipts without redispatch or leaking errors", async t => {
  const descriptorPath = await descriptor(t);
  const good = task("completed", remote);
  const missing = { code: -32002, message: "private details" };
  const cases: [string, (id: string) => Response][] = [
    ["invalid_receipt", id => Response.json({ jsonrpc: "1.0", id, result: good })],
    ["invalid_receipt", () => Response.json({ jsonrpc: "2.0", id: "other", result: good })],
    ["invalid_receipt", id => Response.json({ jsonrpc: "2.0", id, result: good, error: missing })],
    ["invalid_receipt", id => Response.json({ jsonrpc: "2.0", id, result: task("unexpected", remote) })],
    ["invalid_receipt", () => new Response("invalid json")],
    ...[
      { ...good, id: "wrong-task" },
      { ...good, metadata: undefined },
      { ...good, metadata: { ...good.metadata, agentId: "wrong-worker" } },
      task("completed", local),
    ].map((result): [string, (id: string) => Response] =>
      ["target_mismatch", id => Response.json({ jsonrpc: "2.0", id, result })]),
    ["task_missing", id => Response.json({ jsonrpc: "2.0", id, error: missing })],
    ["rpc_error", id => Response.json({ jsonrpc: "2.0", id, error: { ...missing, code: -32010 } })],
    ["transport_error", () => new Response("private details", { status: 502 })],
    ["transport_error", () => { throw new Error("secret token"); }],
    ["transport_error", () => { throw new DOMException("timeout", "TimeoutError"); }],
  ];
  for (const [reason, respond] of cases) {
    const methods: string[] = [];
    const result = await readAdTask({ ...target, peer: remote }, {
      descriptorPath,
      fetch: async (_, init) => {
        const rpc = JSON.parse(String(init?.body));
        methods.push(rpc.method);
        return respond(rpc.id);
      },
    });
    assert.deepEqual(result, { state: "unknown", reason });
    assert.deepEqual(methods, ["tasks/get"]);
  }
});

test("unsafe targets and descriptor origins fail before any network access", async t => {
  let attempts = 0;
  const fetch = async () => { attempts++; return new Response(); };
  const descriptorPath = await descriptor(t);
  assert.ok(isAdTarget(target));
  assert.ok(isAdTarget({ ...target, peer: "local" }));
  assert.ok(isAdTarget({ ...target, peer: remote }));
  for (const bad of [{ agentId: ".." }, { taskId: "" }, { peer: "device-name" }, { peer: "../local" }]) {
    assert.equal(isAdTarget({ ...target, ...bad }), false);
    assert.deepEqual(await readAdTask({ ...target, ...bad }, { descriptorPath, fetch }),
      { state: "unknown", reason: "invalid_target" });
  }
  for (const bad of [{ base_url: "https://example.invalid" }, { base_url: hub.base_url + "@example.invalid" },
    { base_url: hub.base_url + "/extra" }, { auth_token: "" }, { endpoint_id: "" }]) {
    const file = await descriptor(t, { ...hub, ...bad });
    assert.deepEqual(await readAdTask(target, { descriptorPath: file, fetch }),
      { state: "unknown", reason: "hub_unavailable" });
  }
  assert.equal(attempts, 0);
});
