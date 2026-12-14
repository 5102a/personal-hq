import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { execSilent } from "../src/exec/silent-exec.js";
import { legacyPrefix } from "../src/trace/legacy.js";
import type { TraceInput } from "../src/trace/model.js";
import { digest } from "../src/state/actions.js";
import { appendTrace, freezeLegacyBeforeMutation, pendingKeys, readTrace, recordTrace, recoverTrace, safeTraceId, traceStamp } from "../src/trace/store.js";

function run(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-journal-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "task-01");
  fs.mkdirSync(dir);
  const state = { runId: "task-01", factoryId: "factory", projectId: "one", specId: "mask-demo" };
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
  const trace = path.join(dir, "trace");
  return { dir, state, trace, log: path.join(trace, "events.jsonl"), index: path.join(trace, "index") };
}

const sample: TraceInput = {
  kind: "agent", type: "agent.started", spanId: "agent:task-01", source: "test",
  sourceEventId: "first", status: "running",
};

test("idempotent redelivery, explicit late occurrences, conflict isolation and metadata allowlist", t => {
  const { dir, log, trace } = run(t);
  assert.equal(readTrace(dir).coverage.legacy, true);
  assert.equal(fs.existsSync(trace), false);
  const token = "sk-" + "example".repeat(4);
  const input = {
    ...sample, role: "worker", model: "team/model", inputDigest: "not a digest", nodeId: "node:" + token,
    evidenceRefs: ["proof:1", "folder/report.log", token], error: "not in trace", reason: "provider_timeout",
    tool: "run a command", runId: "forged", ts: "yesterday", seq: 200, tokensIn: 0, costUsd: undefined,
  };
  const first = recordTrace(dir, input);
  assert.equal(first.runId, "task-01");
  assert.equal(first.specId, "mask-demo");
  assert.equal(first.model, "team/model");
  assert.equal(first.spanId, "agent:task-01");
  assert.equal(first.tokensIn, 0);
  assert.equal(first.costUsd, undefined);
  assert.deepEqual(first, recordTrace(dir, input));
  assert.throws(() => recordTrace(dir, { ...input, status: "failed" }), /conflict/);
  assert.equal(appendTrace(dir, { ...input, status: "failed" }), undefined);
  assert.equal(safeTraceId("agent:task-01"), "agent:task-01");
  const occurredAt = "2020-01-01T00:00:00Z";
  const second = recordTrace(dir, { ...sample, source: "other", occurredAt });
  assert.equal(second.seq, 2);
  assert.equal(second.occurredAt, occurredAt);
  assert.ok(second.ts > occurredAt);
  const { coverage, events } = readTrace(dir);
  assert.deepEqual(events, [first, second]);
  assert.ok(coverage.issues.includes("source_conflict"));
  assert.equal(coverage.complete, false);
  const persisted = fs.readFileSync(log, "utf8") + fs.readFileSync(path.join(trace, "issues.jsonl"), "utf8");
  for (const value of [token, input.error, "folder", input.tool, input.inputDigest, input.runId]) {
    assert.ok(!persisted.includes(value));
  }
});

test("receiver failure retains sanitized pending writes, history is read-only, append drains backlog", t => {
  const { dir, log, trace } = run(t);
  fs.mkdirSync(log, { recursive: true });
  assert.equal(appendTrace(dir, { ...sample, taskId: "private task description" }), undefined);
  assert.equal(recoverTrace(dir), false);
  assert.equal(readTrace(dir).coverage.pending, 1);
  assert.equal(traceStamp(dir), undefined);
  assert.deepEqual(pendingKeys(dir), new Set([digest([sample.source, sample.sourceEventId])]));
  fs.rmdirSync(log);
  const pending = path.join(trace, "pending");
  const file = path.join(pending, fs.readdirSync(pending)[0]!);
  assert.ok(!fs.readFileSync(file, "utf8").includes("private task"));
  assert.equal(readTrace(dir).events.length, 0);
  assert.equal(fs.existsSync(log), false);
  fs.writeFileSync(path.join(pending, "broken.json"), "bad data");
  recordTrace(dir, { ...sample, sourceEventId: "next" });
  const { events, coverage } = readTrace(dir);
  assert.equal(coverage.pending, 0);
  assert.equal(pendingKeys(dir).size, 0);
  assert.ok(coverage.issues.includes("invalid_pending"));
  assert.deepEqual(events.map(e => e.sourceEventId), ["first", "next"]);
  assert.ok(traceStamp(dir));
});

test("missing interior and tail rows reserve their numbers, corrupt input cannot masquerade as events", t => {
  const { dir, log, index } = run(t);
  for (let i = 1; i <= 5; i++) recordTrace(dir, { ...sample, sourceEventId: String(i) });
  const before = traceStamp(dir);
  const lines = fs.readFileSync(log, "utf8").trim().split("\n");
  fs.writeFileSync(log, [lines[0], lines[2]!.replace("agent.started", "agent.changed"), lines[3], "{bad"].join("\n"));
  assert.notEqual(traceStamp(dir), before);
  const { coverage } = readTrace(dir);
  assert.deepEqual(coverage.gaps, [{ from: 2, to: 3 }, { from: 5, to: 5 }]);
  assert.equal(coverage.lastSeq, 5);
  assert.ok(coverage.issues.includes("corrupt_event"));
  assert.equal(coverage.complete, false);
  assert.equal(recordTrace(dir, sample).seq, 6);
  assert.deepEqual(readTrace(dir).events.map(e => e.seq), [1, 4, 6]);
  fs.unlinkSync(index);
  recoverTrace(dir);
  assert.equal(recordTrace(dir, sample).seq, 6);
  assert.equal(recordTrace(dir, { ...sample, sourceEventId: "new" }).seq, 7);
});

test("scope changes, directory mismatch and redirected files fail closed", t => {
  const { dir, state, trace, log } = run(t);
  recordTrace(dir, sample);
  const stateFile = path.join(dir, "state.json");
  fs.writeFileSync(stateFile, JSON.stringify({ ...state, projectId: "other" }));
  assert.deepEqual(readTrace(dir).events, []);
  fs.writeFileSync(stateFile, JSON.stringify({ ...state, runId: "wrong" }));
  assert.equal(appendTrace(dir, sample), undefined);
  fs.writeFileSync(stateFile, JSON.stringify(state));
  const other = path.join(trace, "elsewhere");
  fs.linkSync(log, other);
  const before = fs.readFileSync(other);
  assert.equal(appendTrace(dir, { ...sample, sourceEventId: "more" }), undefined);
  assert.deepEqual(fs.readFileSync(other), before);
  assert.equal(readTrace(dir).events.length, 0);
});

test("warm appends do not re-read a growing journal", t => {
  const { dir, log, index } = run(t);
  recordTrace(dir, sample);
  const reads = t.mock.method(fs, "readFileSync");
  for (let i = 0; i < 24; i++) recordTrace(dir, { ...sample, sourceEventId: String(i) });
  const whole = reads.mock.calls.filter(call => [log, index].includes(String(call.arguments[0])));
  reads.mock.restore();
  assert.equal(whole.length, 0);
  assert.equal(readTrace(dir).events.length, 25);
});

function child(dir: string, body: string) {
  const moduleURL = new URL("../src/trace/store.js", import.meta.url).href;
  const code = [
    "import fs from 'node:fs'; import { recordTrace } from " + JSON.stringify(moduleURL) + ";",
    "const dir = " + JSON.stringify(dir) + ", sample = " + JSON.stringify(sample) + ";",
    body,
  ].join("\n");
  return execSilent({
    command: process.execPath, args: ["--input-type=module", "-e", code], timeoutSec: 20,
    mode: "pythonw", pythonwPath: process.env.SF_TEST_PYTHONW,
  });
}

test("two OS processes race duplicate and distinct deliveries, producing a single total order", async t => {
  const { dir } = run(t);
  const results = await Promise.all(["a", "b"].map(prefix => child(dir, [
    "for (let i = 0; i < 12; i++) {",
    "  recordTrace(dir, { ...sample, sourceEventId: 'shared' + i });",
    "  recordTrace(dir, { ...sample, sourceEventId: '" + prefix + "' + i });",
    "}",
  ].join("\n"))));
  for (const r of results) assert.equal(r.exitCode, 0, r.stderr);
  const { events, coverage } = readTrace(dir);
  assert.equal(coverage.complete, true);
  assert.deepEqual(events.map(e => e.seq), Array.from({ length: 36 }, (_, i) => i + 1));
  assert.equal(new Set(events.map(e => e.sourceEventId)).size, 36);
});

test("process dies after event flush before index and acknowledgement, recovery is idempotent", async t => {
  const { dir, trace } = run(t);
  const result = await child(dir, [
    "const append = fs.appendFileSync;",
    "fs.appendFileSync = (name, ...args) => {",
    "  append(name, ...args);",
    "  if (name.endsWith('events.jsonl')) process.exit(71);",
    "};",
    "recordTrace(dir, sample);",
  ].join("\n"));
  assert.equal(result.exitCode, 71, result.stderr);
  assert.ok(fs.existsSync(path.join(trace, "writer.lock")));
  assert.equal(readTrace(dir).coverage.pending, 1);
  assert.equal(recoverTrace(dir), true);
  assert.equal(recoverTrace(dir), true);
  assert.equal(recordTrace(dir, sample).seq, 1);
  const { coverage, events } = readTrace(dir);
  assert.equal(coverage.complete, true);
  assert.equal(events.length, 1);
  assert.equal(coverage.pending, 0);
});

test("freeze a sanitized legacy prefix once on upgrade and keep its partial coverage", t => {
  const { dir, log } = run(t);
  const old = path.join(dir, "events.jsonl");
  const row = {
    seq: 1, sessionId: "task-01", factoryId: "factory", ts: "2025-01-01T00:00:00.000Z",
    type: "session.created", payload: { error: "hidden detail" },
  };
  const call = { ...row, seq: 3, ts: "2025-01-01T00:00:15.000Z", type: "provider.invoked",
    payload: { providerId: "agent-id", stage: "build" } };
  fs.writeFileSync(old, [row, { ...row, seq: 2, factoryId: "different" }, call]
    .map(e => JSON.stringify(e)).join("\n") + "\n");
  const previous = legacyPrefix(dir, readTrace(dir).traceId);
  assert.equal(previous.length, 2);
  const first = recordTrace(dir, sample);
  assert.equal(first.seq, 3);
  fs.appendFileSync(old, JSON.stringify({ ...row, seq: 4, type: "session.completed" }) + "\n");
  const next = recordTrace(dir, { ...sample, sourceEventId: "next" });
  assert.equal(next.seq, 4);
  const { events, coverage } = readTrace(dir);
  assert.equal(coverage.legacy, true);
  assert.equal(coverage.complete, false);
  assert.deepEqual(events.slice(0, previous.length), previous);
  assert.deepEqual(events.map(e => e.sourceEventId), ["legacy:1", "legacy:2", "first", "next"]);
  assert.equal(events[1]?.ts, call.ts);
  assert.equal(events[0]?.occurredAt, row.ts);
  assert.ok(!fs.readFileSync(log, "utf8").includes("hidden detail"));
});

test("recovery avoids contention and rescans only pending runs, cache stamp tracks business outboxes", t => {
  const { dir, trace, log } = run(t);
  fs.mkdirSync(log, { recursive: true });
  assert.equal(appendTrace(dir, sample), undefined);
  fs.rmdirSync(log);
  const lock = path.join(trace, "writer.lock");
  fs.writeFileSync(lock, process.pid + "-busy");
  assert.equal(recoverTrace(dir), false);
  fs.unlinkSync(lock);
  assert.equal(recoverTrace(dir), true);
  assert.equal(readTrace(dir).coverage.complete, true);
  const reads = t.mock.method(fs, "readFileSync");
  assert.equal(recoverTrace(dir), true);
  const visited = reads.mock.calls.map(call => String(call.arguments[0]));
  reads.mock.restore();
  assert.ok(!visited.includes(log));
  for (const name of ["progress.json", "signals.json"]) {
    const before = traceStamp(dir);
    fs.writeFileSync(path.join(dir, name), "{}");
    assert.notEqual(traceStamp(dir), before);
  }
});

test("scope drift cannot relabel prior events or a warm writer's duplicate acknowledgement", t => {
  const { dir, state, log } = run(t);
  const change = (workflowVersion: string) => fs.writeFileSync(path.join(dir, "state.json"),
    JSON.stringify({ ...state, workflowVersion }));
  change("original");
  const first = recordTrace(dir, sample);
  const before = fs.readFileSync(log);
  change("changed");
  assert.equal(appendTrace(dir, sample), undefined);
  const { events, coverage } = readTrace(dir);
  assert.equal(events.length, 0);
  assert.ok(coverage.issues.includes("scope_mismatch"));
  assert.deepEqual(coverage.gaps, [{ from: 1, to: 1 }]);
  assert.deepEqual(fs.readFileSync(log), before);
  change("original");
  assert.equal(recoverTrace(dir), true);
  assert.deepEqual(readTrace(dir).events, [first]);
});

test("outage recovery preserves order even when many sends share one wall clock millisecond", t => {
  const { dir, log } = run(t);
  fs.mkdirSync(log, { recursive: true });
  const clock = t.mock.method(Date, "now", () => 1700000000000);
  const ids = Array.from({ length: 12 }, (_, i) => "shared-ms-" + i);
  for (const sourceEventId of ids) assert.equal(appendTrace(dir, { ...sample, sourceEventId }), undefined);
  clock.mock.restore();
  fs.rmdirSync(log);
  assert.equal(recoverTrace(dir), true);
  assert.deepEqual(readTrace(dir).events.map(e => e.sourceEventId), ids);
});

test("before mutation, snapshot an old explicit-config run once, preserving the old status and its time", t => {
  const { dir, state, trace } = run(t);
  const original = {
    ...state, factoryId: undefined, status: "passed", startedAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-01T00:03:00.000Z", error: "private message",
  };
  const file = path.join(dir, "state.json");
  fs.writeFileSync(file, JSON.stringify(original));
  const old = legacyPrefix(dir, readTrace(dir).traceId, true);
  assert.equal(old.length, 2);
  assert.equal(fs.existsSync(trace), false);
  assert.equal(freezeLegacyBeforeMutation(dir), true);
  fs.writeFileSync(file, JSON.stringify({ ...original, status: "cancelled", updatedAt: "2025-01-02T00:00:00Z" }));
  assert.equal(freezeLegacyBeforeMutation(dir), true);
  recordTrace(dir, { ...sample, type: "operator.intervened", kind: "intervention" });
  const { events, coverage } = readTrace(dir);
  assert.deepEqual(events.slice(0, 2), old);
  assert.equal(events[1]?.ts, original.updatedAt);
  assert.equal(events[1]?.status, "passed");
  assert.equal(events[1]?.factoryId, undefined);
  assert.equal(events[2]?.seq, 3);
  assert.equal(coverage.complete, false);
  assert.equal(coverage.legacy, true);
  assert.ok(!JSON.stringify(events).includes(original.error));
});

test("a first write without the pre-mutation boundary never backfills today's state", t => {
  const { dir, state } = run(t);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
    ...state, status: "passed", startedAt: "2025-01-01T00:00:00Z", updatedAt: "2025-01-01T00:30:00Z",
  }));
  const first = recordTrace(dir, sample);
  assert.equal(freezeLegacyBeforeMutation(dir), true);
  assert.deepEqual(readTrace(dir).events, [first]);
});

test("a failed legacy freeze cannot later substitute a newer status for the unobserved past", t => {
  const { dir, state, log } = run(t);
  const save = (status: string) => fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({
    ...state, status, startedAt: "2025-01-01T00:00:00Z", updatedAt: "2025-01-01T00:30:00Z",
  }));
  save("passed");
  const rename = fs.renameSync;
  const fail = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === log) throw Object.assign(new Error("simulated full disk"), { code: "ENOSPC" });
    rename(from, to);
  });
  assert.equal(freezeLegacyBeforeMutation(dir), false);
  fail.mock.restore();
  save("cancelled");
  freezeLegacyBeforeMutation(dir);
  const first = recordTrace(dir, sample);
  assert.deepEqual(readTrace(dir).events, [first]);
});

test("brief sharing violations on spool publication retry only rename on Windows", {
  skip: process.platform !== "win32",
}, t => {
  const { dir } = run(t);
  const rename = fs.renameSync;
  let denied = false;
  const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (!denied && path.basename(path.dirname(String(to))) === "pending") {
      denied = true;
      throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
    }
    rename(from, to);
  });
  const event = recordTrace(dir, sample);
  mock.mock.restore();
  assert.equal(denied, true);
  assert.deepEqual(readTrace(dir).events, [event]);
});
