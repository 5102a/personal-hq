import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { configuredTraces, createFactoryKernel, createRemoteFactoryClient } from "../src/kernel/index.js";
import { startFactoryServer } from "../src/server/index.js";
import { randomUUID } from "node:crypto";
import { claim } from "../src/state/actions.js";
import { resourceLockPath } from "../src/engine/execution-nodes.js";
import { loadRunState, saveRunState, writeRunReceipt } from "../src/engine/gate.js";
import { recordApprovalRequest } from "../src/delivery/approvals.js";
import { waitSpanId } from "../src/trace/runtime.js";
import { recordTrace } from "../src/trace/store.js";

function fixture(t: TestContext) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-trace-sdk-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
  const factory = kernel.registry.createManaged({ id: "fixture", preset: "minimal" });
  const scope = { factoryId: factory.id, projectId: "alpha" };
  function seed(runId: string, fields: Record<string, unknown> = {}) {
    const dir = path.join(factory.runsDir!, runId);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
      ...scope, configPath: factory.configPath, runId, specId: "order", requirementId: "req-a",
      startedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:01:30Z",
      status: "passed", error: "sensitive content", ...fields,
    }));
    return dir;
  }
  return { kernel, traces: kernel.traces, factory, scope, seed };
}

test("legacy reads expose verified milestones but never raw payloads or an invented complete trace", t => {
  const { traces, scope, seed, factory } = fixture(t);
  const dir = seed("old", { requirementId: "sensitive content" });
  const file = path.join(dir, "events.jsonl");
  const write = (seq: number, type: string, extra = {}) => fs.appendFileSync(file, JSON.stringify({
    seq, type, ts: "2026-01-01T00:01:00Z", sessionId: "old", factoryId: scope.factoryId,
    payload: { stage: "build", error: "sensitive content", allPassed: false }, ...extra,
  }) + "\n");
  write(1, "session.created");
  write(2, "agent.output");
  write(3, "stage.changed");
  write(4, "session.completed", { factoryId: "foreign" });
  write(5, "session.completed", { sessionId: "other" });
  write(6, "check.completed");
  fs.appendFileSync(file, "{broken");
  const old = traces.get("old", scope);
  assert.deepEqual(old.events.map(e => e.type), ["session.created", "stage.changed", "check.completed"]);
  assert.equal(old.events.at(-1)?.status, "failed");
  assert.equal(old.summary.status, "running");
  assert.equal(old.coverage.legacy, true);
  assert.equal(old.coverage.complete, false);
  assert.doesNotMatch(JSON.stringify(old), /sensitive content|agent.output|session.completed/);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["events.jsonl", "state.json"]);
  const fallback = seed("fallback", { projectId: undefined, factoryId: undefined });
  assert.equal(configuredTraces(factory.configPath).get("fallback", {}).summary.status, "passed");
  assert.throws(() => traces.get("fallback", scope), /not found/i);
  assert.equal(traces.get("fallback", { factoryId: scope.factoryId }).summary.status, "passed");
  assert.deepEqual(fs.readdirSync(fallback), ["state.json"]);
  recordTrace(dir, { kind: "run", type: "run.resumed", spanId: "run", status: "running" });
  const upgraded = traces.get("old", scope);
  assert.equal(upgraded.coverage.legacy, true);
  assert.deepEqual(upgraded.events.slice(0, old.events.length), old.events);
  assert.equal(upgraded.coverage.complete, false);
  assert.deepEqual(upgraded.events.map(e => e.type), [...old.events.map(e => e.type), "run.resumed"]);
  assert.deepEqual(upgraded.events.map(e => e.seq), [1, 2, 3, 4]);
  assert.doesNotMatch(JSON.stringify(upgraded), /sensitive content/);
  const partial = seed("partial");
  recordTrace(partial, { kind: "run", type: "run.resumed", spanId: "run", status: "running" });
  assert.ok(traces.get("partial", scope).coverage.issues.includes("missing_start"));
});

test("scoped archive, safe host spans, replay and summary invalidation", t => {
  const { traces, scope, seed } = fixture(t);
  const dir = seed("one");
  seed("wrong-project", { projectId: "beta" });
  seed("wrong-factory", { factoryId: "foreign" });
  seed("wrong-config", { configPath: "other" });
  seed("moved", { runId: "one" });
  recordTrace(dir, { kind: "run", type: "run.created", spanId: "run", status: "running", relatedRunId: "prior" });
  recordTrace(dir, { kind: "agent", type: "agent.started", spanId: "agent:a", parentSpanId: "run",
    providerId: "worker-a", status: "running" });
  const input = { spanId: "tool1", parentSpanId: "agent:a", sourceEventId: "start",
    tool: "inspect", status: "running" as const, evidenceRefs: ["proof-a", "private data"] };
  const event = traces.recordTool("one", scope, input);
  assert.deepEqual(traces.recordTool("one", scope, input), event);
  assert.doesNotMatch(JSON.stringify(event), /private data/);
  for (const extra of [{ parentSpanId: "run" }, { kind: "gate" }, { live: "confirmed" }, { type: "run.passed" }]) {
    assert.throws(() => traces.recordTool("one", scope, { ...input, ...extra }));
  }
  for (const projectId of ["beta", undefined]) {
    assert.throws(() => traces.recordTool("one", { ...scope, projectId }, input), /scope/);
  }
  for (const id of ["wrong-project", "wrong-factory", "wrong-config", "moved", "../one"]) {
    assert.throws(() => traces.get(id, scope));
  }
  assert.deepEqual(traces.list(scope).map(s => s.runId), ["one"]);
  const before = traces.get("one", scope);
  assert.equal(before.summary.previousRunId, "prior");
  assert.equal(before.coverage.complete, true);
  for (const q of ["req-A", "proof-a", "worker-a", "inspect"]) assert.equal(traces.list({ ...scope, q }).length, 1);
  assert.deepEqual(traces.list({ ...scope, offset: 1 }), []);
  assert.deepEqual(traces.list({ ...scope, from: "2026-01-02T00:00:00Z" }), []);
  assert.throws(() => traces.list({ ...scope, limit: 0 }));
  assert.throws(() => traces.get("one", { ...scope, afterSeq: -1 }));
  recordTrace(dir, { kind: "run", type: "run.failed", spanId: "run", status: "failed", reason: "provider_timeout" });
  assert.equal(traces.list({ ...scope, status: "timeout" })[0]?.status, "failed");
  assert.equal(before.summary.liveness, "unconfirmed");
  delete before.summary.liveness;
  delete before.coverage.liveness;
  assert.deepEqual(traces.replay("one", { ...scope, atSeq: 3 }), before);
  const delta = traces.get("one", { ...scope, afterSeq: 2, limit: 1 });
  assert.deepEqual(delta.events, [event]);
  assert.equal(delta.projection.status, "failed");
  assert.equal(traces.replay("one", { ...scope, atSeq: 0 }).summary.status, "unknown");
  const log = path.join(dir, "trace", "events.jsonl");
  const rows = fs.readFileSync(log, "utf8").split("\n");
  rows.splice(1, 1);
  fs.writeFileSync(log, rows.join("\n"));
  assert.equal(traces.list({ ...scope, status: "gap" })[0]?.coverage.complete, false);
});

test("remote SDK reads are authenticated, scoped and use the same historical projection", async t => {
  const { kernel, traces, scope, seed } = fixture(t);
  const dir = seed("one");
  recordTrace(dir, { kind: "run", type: "run.created", spanId: "run", status: "running" });
  const server = await startFactoryServer({ kernel, port: 0, writeDescriptor: false });
  t.after(() => server.close());
  const remote = createRemoteFactoryClient({ baseUrl: server.url, token: server.token }).traces;
  await assert.rejects(createRemoteFactoryClient({ baseUrl: server.url }).traces.list(scope));
  assert.deepEqual((await remote.list(scope)).map(row => row.runId), ["one"]);
  assert.deepEqual((await remote.get("one", scope)).events, traces.get("one", scope).events);
  assert.deepEqual((await remote.replay("one", { ...scope, atSeq: 0 })).events, []);
});

test("pending journal recovery never executes operations and does not run during replay", t => {
  const { scope, seed, traces } = fixture(t);
  const dir = seed("pending");
  recordTrace(dir, { kind: "run", type: "run.created", status: "running", spanId: "run" });
  const release = claim(path.join(dir, "trace", "writer.lock"));
  try {
    assert.throws(() => recordTrace(dir, {
      kind: "stage", status: "running", type: "stage.started", spanId: "stage:1", source: "engine",
      sourceEventId: "stage1", parentSpanId: "run",
    }), /unavailable/);
  } finally { release(); }
  const pending = path.join(dir, "trace", "pending");
  const file = path.join(pending, fs.readdirSync(pending)[0]!);
  const state = fs.readFileSync(path.join(dir, "state.json"));
  assert.equal(traces.get("pending", scope).coverage.pending, 1);
  assert.equal(traces.replay("pending", { ...scope, atSeq: 1 }).events.length, 1);
  assert.throws(() => traces.recover("pending", { ...scope, projectId: "beta" }));
  assert.equal(fs.existsSync(file), true);
  assert.deepEqual(traces.recoverPending(), { failed: 0 });
  assert.equal(fs.existsSync(file), false);
  traces.recover("pending", scope);
  assert.deepEqual(traces.get("pending", scope).events.map(e => e.type), ["run.created", "stage.started"]);
  assert.deepEqual(fs.readFileSync(path.join(dir, "state.json")), state);
});

test("kernel cancellation and rejection close their wait, decision and receipt only once", async t => {
  const { kernel, scope, factory, traces, seed } = fixture(t);
  const { spec, specPath } = kernel.factories.createSpec(scope.factoryId, { id: "order" });
  for (const status of ["rejected", "cancelled"] as const) {
    const dir = seed(status);
    const state = loadRunState(dir);
    const since = new Date().toISOString();
    Object.assign(state, {
      currentStage: "plan", status: "paused_for_approval", specPath, configPath: factory.configPath,
      wait: { reason: "yellow_gate_approval", since, approvalId: "one", gaps: [] },
      lastChecks: [], nodes: [], providersUsed: [], worktreeCreated: false, repairRound: 0,
    });
    const receipt = writeRunReceipt(dir, state, spec, [], []);
    recordApprovalRequest(state, receipt, spec);
    saveRunState(dir, state);
    if (status === "rejected") {
      recordTrace(dir, { kind: "run", type: "run.created", spanId: "run", status: "running" });
      recordTrace(dir, { kind: "wait", type: "wait.started", spanId: waitSpanId(state.wait!), status: "waiting" });
    }
    const prefix = traces.get(status, scope);
    if (status === "cancelled") {
      assert.ok(prefix.coverage.legacy);
      assert.equal(prefix.summary.status, "waiting");
    }
    if (status === "rejected") {
      await kernel.sessions.approve(status, {
        factoryId: scope.factoryId, approvalId: "one", decision: "reject", comment: "private reason", recordAdr: false,
      });
    } else {
      const release = claim(path.join(dir, "resume.lock"));
      try {
        await assert.rejects(kernel.sessions.cancel(status, scope.factoryId), /already in use/);
        assert.equal(loadRunState(dir).status, "paused_for_approval");
      } finally { release(); }
      const file = path.join(dir, "receipt.json");
      fs.writeFileSync(file, JSON.stringify({ ...receipt, runId: "elsewhere" }));
      await assert.rejects(kernel.sessions.cancel(status, scope.factoryId), /Stale waiting receipt/);
      fs.writeFileSync(file, JSON.stringify(receipt));
      await kernel.sessions.cancel(status, scope.factoryId);
    }
    assert.equal((await kernel.sessions.cancel(status, scope.factoryId)).cancelled, false);
    const result = traces.get(status, scope);
    assert.equal(result.summary.status, status);
    assert.deepEqual(result.events.slice(0, prefix.events.length), prefix.events);
    assert.equal(result.events.filter(e => e.type === "wait." + status).length, 1);
    assert.equal(result.events.filter(e => e.type === "approval." + status).length, 1);
    assert.equal(result.events.filter(e => e.type === "receipt.written").length, 1);
    assert.doesNotMatch(JSON.stringify(result), /private reason/);
    const file = path.join(dir, "receipt.json");
    const final = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...final, durationMs: final.durationMs + 1 }));
    const divergent = traces.get(status, scope);
    assert.ok(divergent.coverage.issues.includes("receipt_mismatch"));
    assert.equal(divergent.summary.status, "unknown");
    assert.equal(traces.replay(status, { ...scope, atSeq: result.coverage.lastSeq }).summary.status, status);
  }
});

test("a non-owner cannot cancel a running task or replay present-day process state", async t => {
  const { traces, scope, seed, kernel } = fixture(t);
  const dir = seed("active", { status: "running" });
  const owner = path.join(dir, "trace-owner.json");
  const nonce = randomUUID();
  fs.writeFileSync(owner, JSON.stringify({ nonce, pid: process.pid }));
  recordTrace(dir, { kind: "run", type: "run.created", spanId: "run", status: "running" });
  const stamp = traces.stamp("active", scope);
  assert.equal(traces.list(scope)[0]?.liveness, "owner_present");
  const checkpoint = traces.replay("active", { ...scope, atSeq: 1 });
  assert.ok(!("liveness" in checkpoint.coverage));
  assert.ok(!("liveness" in checkpoint.summary));
  const expectUnchanged = async () => {
    assert.deepEqual(await kernel.sessions.cancel("active", scope.factoryId), {
      sessionId: "active", cancelled: false, reason: "owner_unconfirmed",
    });
    assert.equal(loadRunState(dir).status, "running");
    assert.ok(!fs.existsSync(path.join(dir, "receipt.json")));
    assert.equal(traces.get("active", scope).events.length, 1);
  };
  await expectUnchanged();
  fs.writeFileSync(owner, JSON.stringify({ nonce, pid: 2_147_483_647 }));
  assert.notEqual(traces.stamp("active", scope), stamp);
  assert.equal(traces.list(scope)[0]?.liveness, "unconfirmed");
  assert.equal(traces.get("active", scope).coverage.liveness, "unconfirmed");
  assert.ok(!JSON.stringify(traces.get("active", scope)).includes(nonce));
  assert.deepEqual(traces.replay("active", { ...scope, atSeq: 1 }), checkpoint);
  await expectUnchanged();
});

test("busy journal recovery neither duplicates outbox evidence nor repeats the intervention", async t => {
  const { traces, seed, scope, kernel } = fixture(t);
  const dir = seed("busy", { lastChecks: [], nodes: [], providersUsed: [], worktreeCreated: false });
  recordTrace(dir, { kind: "run", type: "run.created", status: "running", spanId: "run" });
  const release = claim(path.join(dir, "trace", "writer.lock"));
  const pending = path.join(dir, "trace", "pending");
  const start = Date.now();
  let occurredBefore: number;
  try {
    await kernel.sessions.recordIntervention("busy", { id: "clarified", kind: "clarification" }, scope.factoryId);
    occurredBefore = Date.now();
    assert.equal(traces.get("busy", scope).coverage.pending, 1);
    const initial = fs.readdirSync(pending);
    assert.equal(initial.length, 1);
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(traces.recoverPending(1), { failed: 1 });
      assert.deepEqual(fs.readdirSync(pending), initial);
      assert.equal(traces.get("busy", scope).coverage.pending, 1);
    }
    assert.ok(Date.now() - occurredBefore < 1500);
  } finally { release(); }
  assert.deepEqual(traces.recoverPending(1), { failed: 0 });
  assert.deepEqual(traces.recoverPending(1), { failed: 0 });
  const detail = traces.get("busy", scope);
  assert.equal(detail.coverage.pending, 0);
  const events = detail.events.filter(e => e.type === "intervention.recorded");
  assert.equal(events.length, 1);
  assert.ok(Date.parse(events[0]!.occurredAt) >= start && Date.parse(events[0]!.occurredAt) <= occurredBefore);
});

test("a recorded invalid review is diagnosed without changing the historical journal", t => {
  const { traces, seed, scope } = fixture(t);
  const dir = seed("review", { status: "failed_error", currentStage: "verify",
    error: "Local CLI provider 'test' exited 1: private-response\nreview_invalid_decision. No decision accepted." });
  recordTrace(dir, { kind: "run", spanId: "run", type: "run.created", status: "running" });
  recordTrace(dir, { kind: "run", spanId: "run", type: "run.failed", status: "failed", reason: "provider_failed" });
  const original = fs.readFileSync(path.join(dir, "trace", "events.jsonl"));
  assert.equal(traces.list(scope)[0]?.stopReason, "review_invalid_decision");
  const diagnosis = traces.diagnose("review", scope);
  assert.equal(diagnosis.stopReason, "review_invalid_decision");
  assert.equal(diagnosis.failureMode, "provider_error");
  assert.match(diagnosis.remediationHints.join(" "), /boolean/);
  assert.doesNotMatch(JSON.stringify(diagnosis), /private-response/);
  assert.equal(traces.replay("review", { ...scope, atSeq: 1 }).summary.stopReason, undefined);
  assert.deepEqual(fs.readFileSync(path.join(dir, "trace", "events.jsonl")), original);
});

test("a historical terminal budget error is searchable without leaking it into earlier replay", t => {
  const { traces, seed, scope } = fixture(t);
  const dir = seed("slow", { status: "failed_error", error: "Exceeded maxTotalMinutes budget (25m)" });
  recordTrace(dir, { kind: "run", spanId: "run", type: "run.created", status: "running" });
  recordTrace(dir, { kind: "run", spanId: "run", type: "run.failed", status: "failed", reason: "failed_error" });
  const original = fs.readFileSync(path.join(dir, "trace", "events.jsonl"));
  assert.equal(traces.list({ ...scope, status: "timeout" })[0]?.stopReason, "budget_exceeded");
  assert.equal(traces.get("slow", scope).summary.stopReason, "budget_exceeded");
  assert.equal(traces.replay("slow", { ...scope, atSeq: 1 }).summary.stopReason, undefined);
  assert.equal(traces.diagnose("slow", scope).failureMode, "timeout");
  assert.deepEqual(fs.readFileSync(path.join(dir, "trace", "events.jsonl")), original);
});

test("lost owner is a read-only projection; stale heartbeat and PID reuse cannot release or replay a session", async t => {
  const { kernel, traces, scope, seed } = fixture(t);
  const dir = seed("unattended", {
    status: "running", currentStage: "build", lastChecks: [], providersUsed: [], approved: true,
  });
  const owner = path.join(dir, "trace-owner.json");
  const state = path.join(dir, "state.json");
  fs.writeFileSync(owner, JSON.stringify({ pid: 2_147_483_647, nonce: randomUUID() }));
  const previous = fs.readFileSync(state);
  const marker = fs.readFileSync(owner);
  recordTrace(dir, { kind: "run", type: "run.created", spanId: "run", status: "running" });
  recordTrace(dir, { kind: "agent", type: "agent.started", spanId: "agent:build", parentSpanId: "run", status: "running" });
  const current = () => kernel.sessions.list(scope)[0]!;
  const projection = current();
  assert.equal(projection.status, "running");
  assert.equal(projection.health?.status, "needs_reconciliation");
  assert.equal(projection.health?.lastSeq, 2);
  assert.equal((await kernel.sessions.get("unattended", scope.factoryId)).summary.health?.reason, "owner_dead");
  assert.equal(kernel.factories.list()[0]?.activeSessions, 0);
  const server = await startFactoryServer({ kernel, port: 0, writeDescriptor: false });
  t.after(() => server.close());
  const client = createRemoteFactoryClient({ baseUrl: server.url, token: server.token });
  assert.equal((await client.health()).activeSessions, 0);
  const item = kernel.exceptions.list().find(s => s.runId === "unattended");
  assert.equal(item?.metadata?.alertKind, "owner_dead");
  assert.deepEqual(item?.suggestedActions, ["inspect_heartbeat", "inspect_logs"]);
  assert.equal(traces.diagnose("unattended", scope).failureMode, "crash_unconfirmed");
  assert(!fs.existsSync(path.join(dir, "reconciliation.json")));
  assert(!fs.existsSync(path.join(dir, "receipt.json")));
  assert.deepEqual(fs.readFileSync(owner), marker);
  assert.deepEqual(fs.readFileSync(state), previous);
  fs.writeFileSync(owner, "{");
  assert.equal(current().health?.status, "unconfirmed");
  fs.writeFileSync(owner, JSON.stringify({ pid: process.pid, nonce: randomUUID() }));
  fs.utimesSync(owner, new Date(0), new Date(0));
  assert.equal(current().health?.reason, "owner_conflict");
  fs.writeFileSync(owner, JSON.stringify({ pid: process.pid, nonce: randomUUID() }));
  assert.equal(current().health?.status, "active");
  assert.equal(kernel.factories.list()[0]?.activeSessions, 1);
  assert.equal((await client.health()).activeSessions, 1);
  assert(!kernel.exceptions.list().some(s => s.runId === "unattended"));
  assert.deepEqual(fs.readFileSync(state), previous);
});

test("health distinguishes conflicting lease, live silence, and an existing recovery marker without modifying either", async t => {
  const { kernel, seed, scope } = fixture(t);
  const dir = seed("reserved", { status: "running", currentStage: "verify", resourceId: "fixture-slot", lastChecks: [] });
  fs.writeFileSync(path.join(dir, "trace-owner.json"), JSON.stringify({ pid: process.pid, nonce: randomUUID() }));
  fs.writeFileSync(path.join(dir, "heartbeat.json"), JSON.stringify({ pid: process.pid, updatedAt: new Date(1).toISOString() }));
  const lock = resourceLockPath(kernel.homeDir, "fixture-slot");
  const read = () => kernel.sessions.list(scope)[0]!.health;
  assert.equal(read()?.resourceLease, "missing");
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, "2147483647-" + randomUUID());
  assert.equal(read()?.reason, "lease_unconfirmed");
  assert.equal(read()?.resourceLease, "conflict");
  const data = process.pid + "-" + randomUUID();
  fs.writeFileSync(lock, data);
  assert.equal(read()?.status, "silent");
  assert.equal(read()?.resourceLease, "owner_matches");
  const report = path.join(dir, "reconciliation.json");
  fs.writeFileSync(report, JSON.stringify({ runId: "reserved", classification: "needs_reconciliation", reason: "check effects" }));
  const snapshot = fs.readFileSync(report);
  assert.equal(read()?.reason, "reconciliation_required");
  assert.equal((await kernel.sessions.get("reserved", scope.factoryId)).summary.health?.status, "needs_reconciliation");
  assert.deepEqual(fs.readFileSync(report), snapshot);
  assert.equal(fs.readFileSync(lock, "utf8"), data);
});
