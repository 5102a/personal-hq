import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { recordApprovalDecision, recordApprovalRequest, traceApproval } from "../src/delivery/approvals.js";
import { digest } from "../src/state/actions.js";
import { runProgress, updateProgress } from "../src/state/progress.js";
import { dispatchSignal, pendingBusinessTrace, recoverBusinessTrace, type SessionSignal, type SignalHost } from "../src/state/signals.js";
import { projectTrace } from "../src/trace/project.js";
import { waitSpanId } from "../src/trace/runtime.js";
import { appendTrace, readTrace } from "../src/trace/store.js";
import type { FactoryConfig, RunReceipt, RunState, WorkOrder } from "../src/types.js";

function fixture(t: TestContext, approval = false, legacy = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-trace-review-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "run");
  fs.mkdirSync(dir);
  const now = new Date().toISOString();
  const state = {
    runId: "run", factoryId: "factory", projectId: "project", specId: "spec", startedAt: now, updatedAt: now,
    status: approval ? "paused_for_approval" : "passed",
    wait: approval ? { reason: "node_review", nodeId: "review", approvalId: "approval", since: now, gaps: [] } : undefined,
    executionNodes: [
      { id: "delivery", kind: "delivery", target: "private-target", decisionGate: "review" },
      { id: "build", kind: "pipeline", version: "1", environment: "test" },
      { id: "prod", kind: "pipeline", version: "1", environment: "prod", live: true },
    ],
  } as unknown as RunState;
  const receipt = { ...state, kind: "RunReceipt", finishedAt: now } as unknown as RunReceipt;
  const save = () => fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
  save();
  fs.writeFileSync(path.join(dir, "receipt.json"), JSON.stringify(receipt));
  if (!legacy) appendTrace(dir, { kind: "run", type: "run.created", status: "running", spanId: "run" });
  const binding = { runId: state.runId, receiptDigest: digest(receipt) };
  const config = {} as FactoryConfig;
  const events = () => readTrace(dir).events;
  return { state, receipt, binding, dir, save, config, events };
}

test("committed approval records carry a scoped wait link and no free-form rationale", t => {
  const { dir, save, state, receipt, events } = fixture(t, true);
  recordApprovalRequest(state, receipt, {} as WorkOrder);
  const wait = waitSpanId(state.wait!);
  save();
  traceApproval(dir, state, "pending", wait);
  recordApprovalDecision(state, "reject", { approvalBasis: "private rationale" });
  save();
  traceApproval(dir, state, "rejected", wait);
  traceApproval(dir, state, "rejected", wait);
  const rows = events().filter(e => e.kind === "approval");
  assert.deepEqual(rows.map(e => e.status), ["waiting", "rejected"]);
  assert.equal(rows[0]?.spanId, rows[1]?.spanId);
  assert.equal(rows[1]?.parentSpanId, wait);
  assert.equal(rows[1]?.source, "human");
  assert.doesNotMatch(JSON.stringify(rows), /private rationale/);
});

test("manual review and interventions are counted once and the projected delivery follows evidence", async t => {
  const { dir, state, config, receipt, binding, events } = fixture(t);
  const observation = { ...binding, kind: "delivery", target: "private-target", eventId: "private-event",
    nodeId: "delivery", revision: 1, status: "delivered", evidenceRef: "proof-1" } as const;
  await updateProgress(dir, config, { observation });
  const cutoff = events().at(-1)!.seq;
  const review = { eventId: observation.eventId, decision: "confirm" } as const;
  const intervention = { id: "private-unblock", kind: "unblock" } as const;
  for (let i = 0; i < 2; i++) {
    await updateProgress(dir, config, { observation });
    await updateProgress(dir, config, { review });
    await updateProgress(dir, config, { intervention });
  }
  const rows = events();
  assert.equal(projectTrace(rows, cutoff).delivery, "review");
  assert.equal(projectTrace(rows).delivery, "confirmed");
  assert.equal(rows.filter(r => r.kind === "intervention").length, 1);
  assert.equal(rows.filter(r => r.type === "approval.approved").length, 1);
  assert.equal(rows.filter(r => r.type === "observation.received").length, 1);
  assert.equal(runProgress(dir, state, receipt).interventionCount, 2);
  assert.doesNotMatch(JSON.stringify(rows), /private-target|private-event|private-unblock/);
});

test("signal replay cannot repeat host queries, rollback and upstream invalidation preserve old projections", async t => {
  const { dir, binding, config, events } = fixture(t);
  const signal: SessionSignal = { ...binding, factoryId: "factory", eventId: "notify", trigger: "observation", nodeId: "prod" };
  let calls = 0;
  const host: SignalHost = {
    queryNode: async ({ node, eventId, revision }) => {
      calls++;
      if (node.kind !== "pipeline") throw new Error("Unexpected node");
      return { ...binding, eventId, revision, nodeId: node.id, kind: "pipeline", version: node.version,
        environment: node.environment, status: node.live ? "live" : "succeeded", evidenceRef: "proof-" + revision };
    },
  };
  const send = () => dispatchSignal(dir, config, signal, host, async () => assert.fail("Unexpected resume"));
  assert.equal((await send()).outcome, "advanced");
  const first = events();
  assert.equal(projectTrace(first).live, "confirmed");
  assert.equal((await send()).outcome, "duplicate");
  assert.equal(calls, 2);
  assert.deepEqual(events(), first);
  const received = first.find(e => e.type === "signal.received")!;
  assert.equal(first.filter(e => e.type === "observation.received" && e.parentSpanId === received.spanId).length, 2);
  await updateProgress(dir, config, { observation: { ...binding, nodeId: "build", kind: "pipeline", revision: 3,
    environment: "test", version: "1", status: "succeeded", eventId: "rebuilt", evidenceRef: "proof-3" } });
  assert.equal(projectTrace(events()).live, "unknown");
  assert.ok(events().some(e => e.type === "observation.stale" && e.nodeId === "prod"));
  await updateProgress(dir, config, { observation: { ...binding, nodeId: "prod", kind: "pipeline", revision: 4,
    environment: "prod", version: "1", status: "rolled_back", eventId: "reverted", evidenceRef: "proof-4" } });
  const history = events();
  assert.equal(projectTrace(history).live, "rolled_back");
  assert.equal(projectTrace(history, first.at(-1)!.seq).live, "confirmed");
  assert.deepEqual(projectTrace(history).issues, []);
  assert.deepEqual(history.filter(e => e.live).map(e => e.progressRevision), [1, 2, 3, 4]);
});

test("unknown host outcomes remain unresolved until an explicit readback, without raw errors or false approvals", async t => {
  const { dir, state, binding, config, events, save, receipt } = fixture(t, true);
  recordApprovalRequest(state, receipt, {} as WorkOrder);
  const span = waitSpanId(state.wait!);
  save();
  traceApproval(dir, state, "pending", span);
  const signal: SessionSignal = { ...binding, factoryId: "factory", trigger: "approval", eventId: "readback" };
  let approvals = 0;
  const send = (host: SignalHost, input = signal) => dispatchSignal(dir, config, input, host, async opts => {
    approvals++;
    recordApprovalDecision(state, "approve", opts);
    state.status = "running";
    save();
    traceApproval(dir, state, "approved", span);
    return { factoryId: "factory", sessionId: "run", status: "running" };
  });
  const readApproval: NonNullable<SignalHost["readApproval"]> = async req => ({
    ...req, decision: "approved", expiresAt: new Date(Date.now() + 60_000).toISOString(), evidenceRef: "host-proof",
  });
  await assert.rejects(send({ readApproval: async req => ({ ...(await readApproval(req))!, scope: "publish" }) },
    { ...signal, eventId: "wrong" }), /binding/);
  await assert.rejects(send({ readApproval: async () => { throw new Error("private host error"); } }), /private host/);
  assert.equal(approvals, 0);
  assert.equal(events().at(-1)?.status, "unknown");
  assert.equal((await send({ readApproval })).outcome, "resumed");
  assert.equal((await send({ readApproval })).outcome, "duplicate");
  assert.equal(approvals, 1);
  const rows = events();
  assert.equal(rows.filter(e => e.type === "signal.received").length, 2);
  assert.equal(rows.filter(e => e.type === "signal.rejected").length, 1);
  const approved = rows.find(e => e.type === "approval.approved");
  assert.equal(approved?.source, "host");
  assert.deepEqual(approved?.evidenceRefs, ["host-proof"]);
  assert.doesNotMatch(JSON.stringify(rows), /private host error|publish/);
});

// Inject the process boundary immediately after the business rename. The next
// line of production code cannot enqueue a trace event before this interruption.
function interruptCommit(t: TestContext, dir: string, name: string, occurrence = 1) {
  const rename = fs.renameSync;
  const hook = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    rename(from, to);
    if (to === path.join(dir, name) && --occurrence === 0) {
      hook.mock.restore();
      throw new Error("interrupted after commit");
    }
  });
}

test("a committed rollback survives an interrupted trace append and recovers without replay", async t => {
  const { dir, binding, events, config, state, receipt } = fixture(t);
  const common = { ...binding, kind: "pipeline", version: "1" } as const;
  await updateProgress(dir, config, { observation: { ...common, nodeId: "build", environment: "test",
    eventId: "built", revision: 1, status: "succeeded", evidenceRef: "proof-build" } });
  await updateProgress(dir, config, { observation: { ...common, nodeId: "prod", environment: "prod",
    eventId: "live", revision: 2, status: "live", evidenceRef: "proof-live" } });
  const rollback = { observation: { ...common, nodeId: "prod", environment: "prod",
    eventId: "undo", revision: 3, status: "rolled_back", evidenceRef: "proof-rollback" } } as const;
  interruptCommit(t, dir, "progress.json");
  await assert.rejects(updateProgress(dir, config, rollback), /interrupted after commit/);
  const progress = runProgress(dir, state, receipt);
  assert.equal(progress.live, "rolled_back");
  assert.equal("traceOutbox" in progress, false);
  assert.equal(projectTrace(events()).live, "confirmed");
  assert.equal(pendingBusinessTrace(dir), 1);
  const committed = fs.readFileSync(path.join(dir, "progress.json"));
  recoverBusinessTrace(dir);
  assert.equal(pendingBusinessTrace(dir), 0);
  assert.equal(projectTrace(events()).live, "rolled_back");
  recoverBusinessTrace(dir);
  await updateProgress(dir, config, rollback);
  assert.equal(events().filter(e => e.type === "observation.rolled_back").length, 1);
  assert.deepEqual(fs.readFileSync(path.join(dir, "progress.json")), committed);
});

test("duplicate signal repairs a committed result without contacting the host or modifying the inbox", async t => {
  const { dir, binding, config, events } = fixture(t);
  let queries = 0;
  const signal: SessionSignal = { ...binding, factoryId: "factory", trigger: "observation",
    nodeId: "delivery", eventId: "notify" };
  const send = () => dispatchSignal(dir, config, signal, { queryNode: async () => { queries++; return undefined; } },
    async () => assert.fail("Unexpected resume"));
  interruptCommit(t, dir, "signals.json", 2);
  await assert.rejects(send(), /interrupted after commit/);
  const committed = fs.readFileSync(path.join(dir, "signals.json"));
  assert.equal(pendingBusinessTrace(dir), 1);
  assert.equal((await send()).outcome, "duplicate");
  assert.equal(queries, 1);
  assert.equal(pendingBusinessTrace(dir), 0);
  assert.equal(events().filter(e => e.type === "signal.waiting").length, 1);
  assert.deepEqual(fs.readFileSync(path.join(dir, "signals.json")), committed);
});

test("legacy snapshots precede first intervention or observation and never appear on reads or invalid writes", async t => {
  for (const action of ["intervention", "observation", "signal"]) {
    const { dir, binding, config, state, receipt, events } = fixture(t, false, true);
    const observation = { ...binding, nodeId: "build", eventId: "build-a", evidenceRef: "build-proof", revision: 1,
      kind: "pipeline", version: "1", environment: "test", status: "succeeded" } as const;
    runProgress(dir, state, receipt);
    assert.deepEqual(events(), []);
    assert.equal(pendingBusinessTrace(dir), 0);
    await assert.rejects(updateProgress(dir, config, { observation: { ...observation, version: "wrong" } }), /mismatch/);
    assert.equal(fs.existsSync(path.join(dir, "trace")), false);
    if (action === "signal") {
      await dispatchSignal(dir, config, { ...binding, factoryId: "factory", eventId: "wake",
        trigger: "observation", nodeId: "build" }, {}, async () => assert.fail("Unexpected resume"));
    } else if (action === "intervention") {
      await updateProgress(dir, config, { intervention: { id: "clarified", kind: "clarification" } });
    } else {
      await updateProgress(dir, config, { observation });
    }
    const rows = events();
    assert.deepEqual(rows.filter(e => e.source === "legacy").map(e => e.type), ["run.created", "run.snapshot"]);
    assert.equal(rows[1]?.occurredAt, state.updatedAt);
    assert.equal(rows[2]?.kind, action);
    assert.equal(projectTrace(rows, 2).local, "passed");
    assert.equal(projectTrace(rows, 2).live, "unknown");
    assert.equal(readTrace(dir).coverage.legacy, true);
  }
});

test("a delayed publication shared by Trace and business outboxes counts only once", async t => {
  const { dir, config } = fixture(t);
  const link = fs.linkSync;
  const hook = t.mock.method(fs, "linkSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === path.join(dir, "trace", "writer.lock")) throw new Error("Trace unavailable");
    link(from, to);
  });
  await updateProgress(dir, config, { intervention: { id: "manual", kind: "retry" } });
  hook.mock.restore();
  const { events, coverage } = readTrace(dir);
  const queued = { overlap: 0 };
  const pending = pendingBusinessTrace(dir, events, queued);
  assert.equal(coverage.pending, 1);
  assert.equal(pending, 1);
  assert.equal(coverage.pending + pending - queued.overlap, 1);
  recoverBusinessTrace(dir);
  assert.equal(pendingBusinessTrace(dir), 0);
  assert.equal(readTrace(dir).events.filter(e => e.type === "intervention.recorded").length, 1);
});
