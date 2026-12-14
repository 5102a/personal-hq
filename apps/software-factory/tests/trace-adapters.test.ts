import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { AetherA2aAdapter } from "../src/adapters/aether-a2a-adapter.js";
import { CliAgentAdapter } from "../src/adapters/cli-adapter.js";
import { LocalCliAdapter } from "../src/adapters/local-cli-adapter.js";
import { MockAgentAdapter } from "../src/adapters/mock-adapter.js";
import { OpenAICompatibleAdapter } from "../src/adapters/openai-adapter.js";
import { adapterFailure } from "../src/adapters/trace.js";
import type { BuildRequest, PlanRequest } from "../src/adapters/types.js";
import { readTrace } from "../src/trace/store.js";

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-adapter-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runId = path.basename(dir);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ runId, factoryId: "factory" }));
  const req: PlanRequest = {
    runtime: {
      runId, runDir: dir, worktreePath: dir, logsDir: dir, silentExecMode: "pythonw",
      traceSpanId: "agent:node:2", traceNodeId: "node", traceAttempt: 2,
    },
    specView: {
      id: "spec", title: "private-title", riskLevel: "green",
      intent: { goal: "private-goal", requirements: [] },
      scope: { allowedPaths: ["*.txt"] }, deterministicCheckNames: [],
    },
    contextSnippets: [], providerId: "adapter",
  };
  const build: BuildRequest = {
    ...req, round: 1, plan: {
      summary: "private-plan", steps: [], plannedFiles: [], risks: [],
      providerId: "planner", createdAt: new Date().toISOString(),
    },
  };
  const descriptorPath = path.join(dir, "hub.json");
  fs.writeFileSync(descriptorPath, JSON.stringify({ base_url: "https://private-hub.invalid", auth_token: "private-auth" }));
  const aether = new AetherA2aAdapter("adapter", {
    kind: "aether-a2a", agentId: "private-agent", remoteMode: "native",
  }, { descriptorPath });
  const events = () => {
    const journal = readTrace(dir);
    assert.ok(journal.events.length);
    for (const e of journal.events) {
      assert.equal(e.kind, "tool");
      assert.equal(e.parentSpanId, "agent:node:2");
      assert.equal(e.nodeId, "node");
      assert.equal(e.attempt, 2);
    }
    assert.doesNotMatch(JSON.stringify(journal), /private-|node\.exe|process\.stdout|Bearer|\.txt/);
    return journal.events;
  };
  return { req, build, aether, events, dir };
}

test("mock failures before patch can retry, a later patch failure cannot", async t => {
  const { build, dir, events } = fixture(t);
  const mock = new MockAgentAdapter("adapter", { kind: "mock", scenarioPath: "scenario.json" }, dir);
  const scenario = (spec: object) =>
    fs.writeFileSync(path.join(dir, "scenario.json"), JSON.stringify({ builds: { default: spec } }));
  scenario({ throwError: "private-failure" });
  await assert.rejects(mock.build(build), e => adapterFailure(e)?.retrySafe === true);
  assert.equal(events().some(e => e.tool === "workspace.patch"), false);

  scenario({ operations: [
    { action: "write", path: "first.txt", content: "private-write" },
    { action: "write", path: "private-forbidden.js", content: "ignored" },
  ] });
  await assert.rejects(mock.build(build), e => adapterFailure(e)?.retrySafe === false);
  assert.equal(fs.readFileSync(path.join(dir, "first.txt"), "utf8"), "private-write");
  assert.equal(events().at(-1)?.reason, "patch_unconfirmed");
});

test("Aether records real host progress without exposing streaming text or task IDs", async t => {
  const { req, events, aether } = fixture(t);
  const timestamp = "2023-01-01T00:00:00.000Z";
  const frames = ["submitted", "working", "completed"].map(state =>
    "data: " + JSON.stringify({ result: {
      kind: "status-update", taskId: "private-task", final: state === "completed",
      status: { state, timestamp, message: { parts: [{ kind: "text", text: '{"summary":"private-output"}' }] } },
    } }) + "\n\n");
  t.mock.method(globalThis, "fetch", async () =>
    new Response(frames.join(""), { headers: { "Content-Type": "text/event-stream" } }));
  assert.equal((await aether.plan(req)).summary, "private-output");
  const rows = events();
  assert.deepEqual(rows.map(e => e.type), [
    "tool.started", "tool.received", "tool.waiting", "tool.working", "tool.completed",
  ]);
  assert.ok((rows.at(-1)?.waitingMs ?? -1) >= 0);
  assert.match(rows[1]!.taskId!, /^task:[a-f0-9]{64}$/);
  assert.equal(rows[1]!.taskId, rows.at(-1)?.taskId);
  assert.equal(rows[2]?.occurredAt, timestamp);
  assert.equal(new Set(rows.map(e => e.spanId)).size, 1);
});

test("Aether links only explicit protocol negotiation to a second transport call", async t => {
  const { req, events, aether } = fixture(t);
  const methods: string[] = [];
  t.mock.method(globalThis, "fetch", async (_: unknown, init: RequestInit) => {
    const { method } = JSON.parse(String(init.body));
    methods.push(method);
    return Response.json(method === "message/stream" ? { error: { code: -32601 } } : { result: {
      id: "private-task", status: { state: "completed", message: {
        parts: [{ kind: "text", text: '{"summary":"private-output"}' }],
      } },
    } });
  });
  await aether.plan(req);
  assert.deepEqual(methods, ["message/stream", "message/send"]);
  const rows = events();
  assert.equal(rows[1]?.reason, "method_unsupported");
  assert.equal(rows[2]?.previousSpanId, rows[0]?.spanId);
  assert.notEqual(rows[2]?.spanId, rows[0]?.spanId);
  assert.equal(rows.at(-1)?.status, "passed");
});

test("a timeout, an incomplete SSE task and a build 503 cannot trigger another native dispatch", async t => {
  const { build, events, aether } = fixture(t);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    if (calls === 1) throw new DOMException("private-timeout", "TimeoutError");
    if (calls === 2) return new Response('data: {"result":{"taskId":"private-task","status":{"state":"working"}}}\n\n',
      { headers: { "Content-Type": "text/event-stream" } });
    return new Response("private-error", { status: 503 });
  });
  for (const reason of ["provider_timeout", "provider_unconfirmed", "provider_unconfirmed"]) {
    await assert.rejects(aether.build(build), e => adapterFailure(e)?.retrySafe === false);
    const last = events().at(-1);
    assert.equal(last?.status, "unknown");
    assert.equal(last.reason, reason);
  }
  assert.equal(calls, 3);
});

test("chat completion captures actual token counts and digests, never headers or text", async t => {
  const { req, events, dir } = fixture(t);
  const adapter = new OpenAICompatibleAdapter("adapter", {
    kind: "openai-compatible", baseUrl: "https://private-model.invalid", model: "default-model",
    extraHeaders: { Authorization: "Bearer private-auth" },
  }, dir);
  t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { content: '{"summary":"private-output"}' } }],
    usage: { prompt_tokens: 19, completion_tokens: 6 },
  }));
  await adapter.plan({ ...req, execution: { model: "selected-model" } });
  const [start, end] = events();
  assert.equal(start?.model, "selected-model");
  assert.match(start!.inputDigest!, /^sha256:[a-f0-9]{64}$/);
  assert.match(end!.outputDigest!, /^sha256:[a-f0-9]{64}$/);
  assert.equal(end?.costUsd, undefined);
  assert.equal(end?.tokensIn, 19);
  assert.equal(end?.tokensOut, 6);
});

test("reported USD cost can be zero but is never inferred from the model", async t => {
  const { req, events, dir } = fixture(t);
  const adapter = new OpenAICompatibleAdapter("adapter", {
    kind: "openai-compatible", baseUrl: "https://private-model.invalid", model: "model",
  }, dir);
  t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { content: "{}" } }], usage: { cost_usd: 0 },
  }));
  await adapter.plan(req);
  assert.equal(events().at(-1)?.costUsd, 0);
});

test("host cancellation and failure receipts identify the task without attesting to clean rollback", async t => {
  const { aether, build, events } = fixture(t);
  let state = "canceled";
  t.mock.method(globalThis, "fetch", async () => Response.json({ result: {
    id: "private-task", status: { state, message: { parts: [{ kind: "text", text: "private-error" }] } },
  } }));
  for (state of ["canceled", "failed"]) {
    await assert.rejects(aether.build(build), e => adapterFailure(e)?.retrySafe === false);
    const last = events().at(-1);
    assert.equal(last?.status, state === "canceled" ? "cancelled" : "failed");
    assert.match(last!.taskId!, /^task:/);
  }
});

test("only the read-only Aether unavailable response allows fallback on HTTP 503", async t => {
  const { req, aether, events } = fixture(t);
  t.mock.method(globalThis, "fetch", async () => new Response("private-error", { status: 503 }));
  await assert.rejects(aether.plan(req), e => adapterFailure(e)?.retrySafe === true);
  assert.equal(events().at(-1)?.reason, "provider_rejected");
});

test("both CLI adapters record only the actual process boundary", async t => {
  const { req, events } = fixture(t);
  const options = { command: process.execPath, args: ["-e", 'process.stdout.write("private-result")'], timeoutSec: 10 };
  const adapters = [
    new CliAgentAdapter("adapter", { kind: "cli-agent", ...options }),
    new LocalCliAdapter("adapter", { kind: "local-cli", preset: "custom", ...options }),
  ];
  for (const adapter of adapters) assert.equal((await adapter.plan(req)).summary, "private-result");
  const ends = events().filter(e => e.type === "tool.completed");
  assert.deepEqual(ends.map(e => e.tool), ["cli-agent", "local-cli"]);
  assert.ok(ends.every(e => e.bytes === 14 && e.durationMs !== undefined));
});

test("a conflicting task receipt prevents both method negotiation and automatic fallback", async t => {
  const { build, events, aether } = fixture(t);
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => {
    attempts++;
    return Response.json({
      error: { code: -32601 }, result: { id: "private-task", status: { state: "working" } },
    }, { status: 405 });
  });
  await assert.rejects(aether.build(build), e => adapterFailure(e)?.retrySafe === false);
  assert.equal(attempts, 1);
  assert.equal(events().at(-1)?.status, "unknown");
});
