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
import { parseReviewDecision } from "../src/adapters/review.js";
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

test("the review parser accepts one boolean decision and rejects ambiguity", () => {
  assert.deepEqual(parseReviewDecision('{"approved":false}'),
    { approved: false, summary: "", blockers: [], suggestions: [] });
  const valid = { approved: true, summary: 'File: "approved":false', blockers: [], suggestions: ["a:b"] };
  assert.deepEqual(parseReviewDecision("```json\n" + JSON.stringify(valid) + "\n```"), valid);
  for (const raw of [
    "no decision", "null", "[]", "{}", '{"approved":false,"approved":true}',
    '{"approved":false,"\\u0061pproved":true}', 'text {"approved":true}', '{"approved":false} {"approved":true}',
    ...["true", "false", 1, 0, null, [], {}].map(approved => JSON.stringify({ approved })),
    ...[{ blockers: ["stop"] }, { blockers: false }, { suggestions: [1] }, { summary: 1 }, { is_error: true }]
      .map(extra => JSON.stringify({ ...valid, ...extra })),
  ]) assert.throws(() => parseReviewDecision(raw), e => adapterFailure(e)?.reason === "review_invalid_decision");
});

test("a local review envelope preserves rejection and cannot override a conflicting decision", async t => {
  const { build } = fixture(t);
  const call = (envelope: object | string) => new LocalCliAdapter("adapter", {
    kind: "local-cli", preset: "custom", command: process.execPath,
    args: ["-e", "console.log(" + JSON.stringify(typeof envelope === "string" ? envelope : JSON.stringify(envelope)) + ")"],
  }).review({ ...build, checks: [], changedFiles: [], diff: "" });
  const rejected = await call({ result: '{"approved":false,"blockers":["stop"]}', usage: { input_tokens: 2 } });
  assert.equal(rejected.approved, false);
  assert.deepEqual(rejected.blockers, ["stop"]);
  await assert.rejects(call({ approved: false, result: '{"approved":true}' }),
    e => adapterFailure(e)?.reason === "review_invalid_decision");
  await assert.rejects(call({ response: '{"approved":false}', result: '{"approved":true}' }),
    e => adapterFailure(e)?.reason === "review_invalid_decision");
  const approved = JSON.stringify('{"approved":true}');
  await assert.rejects(call('{"result":"invalid","result":' + approved + '}'),
    e => adapterFailure(e)?.reason === "review_invalid_decision");
});

test("an empty HTTP review is an invalid decision, not a safe retry", async t => {
  const { build, dir, events } = fixture(t);
  const model = new OpenAICompatibleAdapter("adapter", {
    kind: "openai-compatible", baseUrl: "https://model.invalid", model: "test",
  }, dir);
  t.mock.method(globalThis, "fetch", async () => Response.json({ choices: [] }));
  await assert.rejects(model.review({ ...build, checks: [], changedFiles: [], diff: "" }),
    e => adapterFailure(e)?.reason === "review_invalid_decision" && !adapterFailure(e)?.retrySafe);
  assert.equal(events().at(-1)?.reason, "review_invalid_decision");
});

test("review adapters reject string decisions without a fallback or raw diagnostic", async t => {
  const { build, aether, dir, events } = fixture(t);
  const review = { ...build, checks: [], changedFiles: [], diff: "" };
  const raw = JSON.stringify({ approved: "false", summary: "private-response", blockers: [], suggestions: [] });
  const options = { command: process.execPath, args: ["-e", "process.stdout.write(" + JSON.stringify(raw) + ")"] };
  t.mock.method(globalThis, "fetch", async () => Response.json({
    choices: [{ message: { content: raw } }],
    result: { id: "private-id", status: { state: "completed", message: { parts: [{ kind: "text", text: raw }] } } },
  }));
  for (const adapter of [
    new CliAgentAdapter("adapter", { kind: "cli-agent", ...options }),
    new LocalCliAdapter("adapter", { kind: "local-cli", preset: "custom", ...options }),
    new OpenAICompatibleAdapter("adapter", { kind: "openai-compatible", baseUrl: "https://model.invalid", model: "test" }, dir),
    aether,
  ]) {
    await assert.rejects(adapter.review(review), error => {
      assert.equal(adapterFailure(error)?.reason, "review_invalid_decision");
      assert.equal(adapterFailure(error)?.retrySafe, false);
      assert.doesNotMatch(String(error), /private-response/);
      return true;
    });
  }
  assert.equal(events().filter(e => e.type === "tool.started").length, 4);
});

test("a read-only runner's invalid decision is a terminal review failure", async t => {
  const { build, events } = fixture(t);
  const cli = new LocalCliAdapter("adapter", {
    kind: "local-cli", preset: "custom", command: process.execPath,
    args: ["-e", 'console.error("review_invalid_decision. No decision accepted.");process.exitCode=1'],
  });
  await assert.rejects(cli.review({ ...build, checks: [], changedFiles: [], diff: "" }),
    e => adapterFailure(e)?.reason === "review_invalid_decision" && !adapterFailure(e)?.retrySafe);
  assert.equal(events().at(-1)?.reason, "review_invalid_decision");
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

test("CLI usage uses only structured terminal envelopes, including explicit free calls", async t => {
  const { req, events } = fixture(t);
  const envelope = { result: JSON.stringify({ summary: "plan", usage: { input_tokens: 9999 } }),
    usage: { input_tokens: 23, output_tokens: 8 }, total_cost_usd: 0 };
  const adapter = new LocalCliAdapter("adapter", {
    kind: "local-cli", preset: "custom", command: process.execPath,
    args: ["-e", "console.log(" + JSON.stringify(JSON.stringify(envelope)) + ")"],
  });
  assert.equal((await adapter.plan(req)).summary, "plan");
  const end = events().at(-1)!;
  assert.deepEqual([end.tokensIn, end.tokensOut, end.costUsd], [23, 8, 0]);
  if (process.platform !== "win32") {
    assert.equal(end.processExited, true);
    assert.ok(end.peakProcesses! >= 1);
  }
});

test("only a proven failed spawn is safe to fall back from, never an arbitrary child exit", async t => {
  const { req, dir, events } = fixture(t);
  req.runtime.silentExecMode = "node-hidden";
  for (const [command, args, safe, reason] of [
    [path.join(dir, "missing"), [], true, "provider_unavailable"],
    [process.execPath, ["-e", "process.exit(127)"], false, "provider_failed"],
    [process.execPath, ["-e", "process.exit(124)"], false, "provider_timeout"],
    [process.execPath, ["-e", 'console.error("Read-only CLI contract failed (provider status)");process.exit(1)'], false, "provider_rejected"],
  ] as const) {
    const adapter = new LocalCliAdapter("adapter", { kind: "local-cli", preset: "custom", command, args: [...args] });
    await assert.rejects(adapter.plan(req), error => adapterFailure(error)?.retrySafe === safe);
    assert.equal(events().at(-1)?.reason, reason);
  }
});

test("Codex usage is read from the terminal turn, not nested tool messages or estimates", async () => {
  const { cliUsage } = await import("../src/adapters/cli-usage.js");
  const embedded = JSON.stringify({ type: "item.completed", usage: { input_tokens: 999 } });
  assert.deepEqual(cliUsage(embedded, true), {});
  const final = JSON.stringify({ type: "turn.completed", usage: { input_tokens: 123, cached_input_tokens: 60, output_tokens: 11 } });
  assert.deepEqual(cliUsage(embedded + "\n" + final, true), { tokensIn: 123, tokensOut: 11, costUsd: undefined });
  assert.deepEqual(cliUsage('{"result":"text","usage":{"input_tokens":-1,"output_tokens":"9"},"total_cost_usd":-1}'),
    { tokensIn: undefined, tokensOut: undefined, costUsd: undefined });
  assert.deepEqual(cliUsage('{"summary":"usage","usage":{"input_tokens":99}}'), {});
});

test("a denied CLI envelope cannot supply a successful plan or be replayed", async t => {
  const { req, events } = fixture(t);
  const raw = JSON.stringify({ response: "misleading", denied_actions: ["private-denial"] });
  const adapter = new LocalCliAdapter("adapter", { kind: "local-cli", preset: "custom",
    command: process.execPath, args: ["-e", "console.log(" + JSON.stringify(raw) + ")"] });
  await assert.rejects(adapter.plan(req), error => adapterFailure(error)?.retrySafe === false);
  assert.equal(events().at(-1)?.reason, "provider_rejected");
});

test("a Codex repair cannot reuse an earlier output file and retains real turn counts", {
  skip: process.platform === "win32",
}, async t => {
  const { build, dir, events } = fixture(t);
  const command = path.join(dir, "fixture-cli");
  fs.writeFileSync(command, `#!/usr/bin/env node
const fs = require("node:fs");
if (!process.argv.includes("--json")) process.exit(3);
if (!fs.existsSync("second")) {
  fs.writeFileSync(process.argv[process.argv.indexOf("-o")+1], "first");
  fs.writeFileSync("second", "");
}
console.log(JSON.stringify({type:"turn.completed", usage:{input_tokens:11,output_tokens:2}}));
`, { mode: 0o700 });
  const adapter = new LocalCliAdapter("adapter", { kind: "local-cli", preset: "codex", command });
  assert.equal((await adapter.build(build)).summary, "first");
  assert.equal(events().at(-1)?.tokensIn, 11);
  await assert.rejects(adapter.build({ ...build, round: 2 }), /valid last message/);
  assert.equal(events().at(-1)?.status, "failed");
});

test("cancellation reaches remote fetches and prevents a retry after dispatch", async t => {
  const { build, events, aether, dir } = fixture(t);
  const openai = new OpenAICompatibleAdapter("adapter", {
    kind: "openai-compatible", baseUrl: "https://example.invalid", model: "test",
  }, dir);
  let controller: AbortController;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    controller.abort();
    assert.equal(init.signal?.aborted, true);
    throw init.signal?.reason;
  });
  for (const adapter of [aether, openai]) {
    controller = new AbortController();
    await assert.rejects(adapter.build({ ...build, runtime: { ...build.runtime, signal: controller.signal } }),
      error => adapterFailure(error)?.retrySafe === false);
    assert.equal(events().at(-1)?.status, "cancelled");
  }
});

test("a nested review timeout remains unconfirmed and never accepts partial output", async t => {
  const { build, events } = fixture(t);
  for (const code of [124, 143, 1]) {
    const adapter = new LocalCliAdapter("adapter", {
      kind: "local-cli", preset: "custom", command: process.execPath,
      args: ["-e", `process.stdout.write(JSON.stringify({ approved: true })); process.exitCode = ${code}`],
    });
    const reason = code === 124 ? "provider_timeout" : code === 143 ? "provider_interrupted" : "provider_failed";
    await assert.rejects(adapter.review({ ...build, diff: "private-diff", changedFiles: [], checks: [] }),
      err => adapterFailure(err)?.reason === reason && adapterFailure(err)?.retrySafe === false);
    assert.equal(events().at(-1)?.reason, reason);
  }
});
