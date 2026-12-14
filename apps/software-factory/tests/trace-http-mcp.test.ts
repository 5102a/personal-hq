import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createFactoryKernel } from "../src/kernel/kernel.js";
import { handleMcpJsonRpc } from "../src/mcp/handler.js";
import { startFactoryServer } from "../src/server/index.js";
import { recordTrace } from "../src/trace/store.js";

function fixture(t: TestContext) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-trace-surface-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
  const factory = kernel.registry.createManaged({ id: "fixture", preset: "minimal" });
  const dir = path.join(factory.runsDir!, "run-1");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
    factoryId: factory.id, configPath: factory.configPath, runId: "run-1", projectId: "demo",
    specId: "spec-1", status: "passed", startedAt: "2026-01-01T00:00:00Z", error: "private fixture detail",
  }));
  recordTrace(dir, { kind: "run", type: "run.started", spanId: "run", status: "running" });
  recordTrace(dir, { kind: "run", type: "run.finished", spanId: "run", status: "passed" });
  return kernel;
}

test("Trace API protects every dynamic route and keeps the projection module public", async t => {
  const server = await startFactoryServer({ kernel: fixture(t), port: 0, writeDescriptor: false });
  t.after(() => server.close());
  const url = server.url + "/api/v1/factories/fixture/traces";
  const headers = { Authorization: "Bearer " + server.token };
  const script = await fetch(server.url + "/trace-project.js");
  assert.match(script.headers.get("content-type")!, /javascript/);
  assert.match(await script.text(), /export function projectTrace/);
  for (const suffix of ["", "/run-1", "/run-1/replay", "/run-1/stream"]) {
    assert.equal((await fetch(url + suffix)).status, 401);
    assert.equal((await fetch(url + suffix, { headers: { ...headers, Origin: "https://example.invalid" } })).status, 403);
    const bad = await fetch(url + suffix + "?projectId=demo&projectId=other", { headers });
    assert.equal(bad.status, 400);
  }
  for (const suffix of ["?token=bad", "?limit=0", "/run-1?afterSeq=1.2", "/run-1/replay?atSeq=-1"]) {
    assert.equal((await fetch(url + suffix, { headers })).status, 400);
  }
  const wrong = await fetch(url + "/run-1/stream?projectId=other", { headers, signal: AbortSignal.timeout(3000) });
  assert.equal(wrong.status, 404);
  assert.doesNotMatch(await wrong.text(), /private fixture detail|state\.json/);
  const list = await fetch(url + "?projectId=demo&limit=1&offset=1", { headers });
  assert.deepEqual(await list.json(), { traces: [] });
});

test("Trace stream resumes after the last event ID and server shutdown closes the stream", { timeout: 10000 }, async t => {
  const server = await startFactoryServer({ kernel: fixture(t), port: 0, writeDescriptor: false });
  const url = server.url + "/api/v1/factories/fixture/traces/run-1/stream?projectId=demo&afterSeq=0";
  const controller = new AbortController();
  let closed = false;
  t.after(async () => {
    controller.abort();
    if (!closed) await server.close();
  });
  const response = await fetch(url, {
    headers: { "X-SF-Token": server.token, "Last-Event-ID": "1" },
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type")!, /text\/event-stream/);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  while (!text.includes("event: coverage")) {
    const chunk = await reader.read();
    if (chunk.done) break;
    text += chunk.value;
  }
  assert.match(text, /id: 2\nevent: trace\ndata: .*"seq":2/);
  assert.match(text, /event: coverage\ndata: .*"lastSeq":2/);
  assert.doesNotMatch(text, /id: 1\n|private fixture detail/);
  await server.close();
  closed = true;
  assert.equal((await reader.read()).done, true);
});

test("Trace MCP tools enforce explicit scope, typed cursors and prefix-only replay", async t => {
  const kernel = fixture(t);
  const call = (name: string, args: Record<string, unknown>) => handleMcpJsonRpc(kernel, {
    id: 1, jsonrpc: "2.0", method: "tools/call", params: { name, arguments: args },
  });
  const scope = { factoryId: "fixture", projectId: "demo" };
  for (const args of [{}, { ...scope, projectId: null }, { ...scope, limit: "2" }, { ...scope, token: "x" }]) {
    assert.ok((await call("sf_list_traces", args))?.error);
  }
  assert.ok((await call("sf_get_trace", { ...scope, projectId: "other", runId: "run-1" }))?.error);
  const replay = await call("sf_replay_trace", { ...scope, runId: "run-1", atSeq: 1 });
  assert.ok(replay?.result);
  assert.match(JSON.stringify(replay.result), /run\.started/);
  assert.doesNotMatch(JSON.stringify(replay.result), /run\.finished|private fixture detail/);
});

function runDir(kernel: ReturnType<typeof fixture>) {
  return path.join(kernel.registry.getEntry("fixture")!.runsDir!, "run-1");
}

test("idle subscriptions skip journal reads and a repaired gap triggers one shared refresh", { timeout: 15000 }, async t => {
  const kernel = fixture(t);
  const log = path.join(runDir(kernel), "trace", "events.jsonl");
  const complete = fs.readFileSync(log, "utf8");
  fs.writeFileSync(log, complete.slice(complete.indexOf("\n") + 1));
  const server = await startFactoryServer({ kernel, port: 0, writeDescriptor: false });
  const headers = { Authorization: "Bearer " + server.token };
  const url = server.url + "/api/v1/factories/fixture/traces/run-1";
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    await server.close();
  });
  const reads = t.mock.method(kernel.traces, "get");
  const probes = t.mock.method(kernel.traces, "stamp");
  const subscribe = async () => {
    const res = await fetch(url + "/stream?projectId=demo", {
      headers, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
    });
    assert.equal(res.status, 200);
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    return async () => {
      while (!text.includes("\n\n")) {
        const chunk = await reader.read();
        assert.ok(!chunk.done);
        text += chunk.value;
      }
      const split = text.indexOf("\n\n");
      const frame = text.slice(0, split);
      text = text.slice(split + 2);
      return frame;
    };
  };
  const clients = await Promise.all([subscribe(), subscribe()]);
  for (const next of clients) {
    assert.match(await next(), /id: 2/);
    assert.match(await next(), /"gaps":\[\{"from":1,"to":1\}\]/);
  }
  const baseline = probes.mock.callCount();
  for (let i = 0; i < 100 && probes.mock.callCount() === baseline; i++) {
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.ok(probes.mock.callCount() > baseline);
  assert.equal(reads.mock.callCount(), 2);
  fs.writeFileSync(log, complete);
  for (const next of clients) assert.match(await next(), /event: coverage\ndata: .*"gaps":\[\]/);
  assert.equal(reads.mock.callCount(), 3);
  const recovered = await fetch(url + "?projectId=demo&afterSeq=0", { headers });
  const data = await recovered.json() as { events: Array<{ seq: number }> };
  assert.deepEqual(data.events.map(event => event.seq), [1, 2]);

  // The journal remains unchanged while the owner disappears. Historical prefixes omit current liveness.
  const stateFile = path.join(runDir(kernel), "state.json");
  const owner = path.join(runDir(kernel), "trace-owner.json");
  fs.writeFileSync(owner, JSON.stringify({ pid: process.pid, nonce: "12345678-1234-1234-1234-123456789abc" }));
  fs.writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(stateFile, "utf8")), status: "running" }));
  for (const next of clients) assert.match(await next(), /"liveness":"owner_present"/);
  fs.unlinkSync(owner);
  for (const next of clients) assert.match(await next(), /"liveness":"unconfirmed"/);
  const historic = await fetch(url + "/replay?projectId=demo&atSeq=1", { headers });
  assert.equal(historic.status, 200);
  assert.doesNotMatch(await historic.text(), /liveness/);
});

test("daemon drains newly pending writes without history readers or business operations", { timeout: 18000 }, async t => {
  const kernel = fixture(t);
  const dir = runDir(kernel);
  const log = path.join(dir, "trace", "events.jsonl");
  const state = fs.readFileSync(path.join(dir, "state.json"), "utf8");
  const server = await startFactoryServer({ kernel, port: 0 });
  t.after(() => server.close());
  const history = t.mock.method(kernel.traces, "get");
  const resume = t.mock.method(kernel.sessions, "resume");
  const approve = t.mock.method(kernel.sessions, "approve");
  fs.renameSync(log, log + ".saved");
  fs.mkdirSync(log);
  try {
    assert.throws(() => recordTrace(dir, { kind: "artifact", type: "artifact.saved", spanId: "artifact:one", status: "passed" }));
  } finally {
    fs.rmdirSync(log);
    fs.renameSync(log + ".saved", log);
  }
  const pending = () => fs.readdirSync(path.join(dir, "trace", "pending")).length;
  assert.equal(pending(), 1);
  for (let i = 0; i < 100 && pending(); i++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(pending(), 0);
  assert.equal(history.mock.callCount(), 0);
  assert.equal(resume.mock.callCount(), 0);
  assert.equal(approve.mock.callCount(), 0);
  assert.equal(fs.readFileSync(path.join(dir, "state.json"), "utf8"), state);
  assert.deepEqual(kernel.traces.get("run-1", { factoryId: "fixture", afterSeq: 2 }).events.map(e => e.type), ["artifact.saved"]);
});

test("SSE backpressure resumes the current batch without re-reading the journal", { timeout: 15000 }, async t => {
  const kernel = fixture(t);
  const links = Array.from({ length: 2000 }, (_, i) => "agent:attempt:with-a-long-identifier:" + i);
  recordTrace(runDir(kernel), { kind: "gate", spanId: "gate:test", links, status: "waiting", type: "gate.waiting" });
  recordTrace(runDir(kernel), { kind: "gate", spanId: "gate:test", status: "passed", type: "gate.passed" });
  const reads = t.mock.method(kernel.traces, "get");
  const server = await startFactoryServer({ kernel, port: 0, writeDescriptor: false });
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    await server.close();
  });
  const response = await fetch(server.url + "/api/v1/factories/fixture/traces/run-1/stream?afterSeq=2", {
    headers: { Authorization: "Bearer " + server.token },
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
  });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  while (!text.includes("event: coverage")) {
    const chunk = await reader.read();
    assert.ok(!chunk.done);
    text += chunk.value;
  }
  assert.deepEqual(text.match(/^id: \d+$/gm), ["id: 3", "id: 4"]);
  assert.ok(text.length > 65536);
  assert.equal(reads.mock.callCount(), 1);
});
