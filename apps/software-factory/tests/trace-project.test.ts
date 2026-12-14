import assert from "node:assert/strict";
import { test } from "node:test";
import type { TraceEvent } from "../src/trace/model.js";
import { projectTrace } from "../src/trace/project.js";

function event(seq: number, change: Partial<TraceEvent> = {}): TraceEvent {
  const ts = new Date(seq * 1000).toISOString();
  return {
    factoryId: "demo", projectId: "widget", specId: "paint", runId: "task", traceId: "trace",
    seq, eventId: "e" + seq, ts, occurredAt: ts, source: "engine", spanId: "run",
    type: "run.started", kind: "run", status: "running", ...change,
  };
}

test("replay isolates attempts and preserves explicit parent, fallback and gate declarations", () => {
  const first = { kind: "agent", spanId: "agent:one", attempt: 1 } as const;
  const retry = { kind: "agent", spanId: "agent:two", attempt: 2 } as const;
  const gate = { kind: "gate", spanId: "gate:release" } as const;
  const rows = [
    event(1),
    event(2, { ...first, type: "agent.started", providerId: "alpha", parentSpanId: "run" }),
    event(3, { ...gate, type: "gate.waiting", status: "waiting", links: ["agent:one"] }),
    event(4, { ...first, type: "agent.failed", status: "failed", reason: "timeout", durationMs: 900 }),
    event(5, { kind: "decision", spanId: "decision:retry", type: "decision.confirmed",
      status: "confirmed", links: ["agent:one"], evidenceRefs: ["receipt"] }),
    event(6, { ...retry, type: "agent.started", providerId: "beta", parentSpanId: "run",
      previousSpanId: "agent:one", links: ["decision:retry"] }),
    event(7, { ...retry, type: "agent.passed", status: "passed", costUsd: 0 }),
    event(8, { ...gate, type: "gate.passed", status: "passed", links: ["agent:one", "agent:two"], waitingMs: 4200 }),
  ];
  const saved = structuredClone(rows);
  const past = projectTrace(rows, 5);
  assert.equal(past.spans.length, 4);
  assert.equal(past.spans[2]?.status, "waiting");
  assert.equal(past.spans[2]?.waitingMs, undefined);
  assert.equal(past.status, "running");
  const final = projectTrace(rows);
  const [root, a, join, decision, b] = final.spans;
  assert.equal(root?.status, "running");
  assert.equal(a?.status, "failed");
  assert.equal(a?.costUsd, undefined);
  assert.equal(b?.costUsd, 0);
  assert.equal(b?.reason, undefined);
  assert.equal(b?.durationMs, undefined);
  assert.equal(b?.providerId, "beta");
  assert.equal(b?.previousSpanId, a?.spanId);
  assert.equal(b?.parentSeq, 6);
  assert.equal(b?.previousSeq, 6);
  assert.deepEqual(b?.links, [decision?.spanId]);
  assert.deepEqual(join?.linkSeqs, [3, 8]);
  assert.equal(join?.waitingMs, 4200);
  assert.equal(b?.startSeq, 6);
  assert.equal(b?.endSeq, 7);
  assert.equal(a?.finishedAt, rows[3]?.occurredAt);
  decision?.evidenceRefs?.push("changed");
  join?.links?.pop();
  assert.deepEqual(rows, saved);
  for (let cursor = 0; cursor <= rows.length; cursor++) {
    assert.deepEqual(projectTrace(rows, cursor), projectTrace(rows.slice(0, cursor)));
  }
});

test("ingestion order, replay deduplication and declared gaps never synthesize missing work", () => {
  const first = event(1);
  const tool = event(4, { type: "tool.passed", kind: "tool", spanId: "tool:x", status: "passed",
    source: "host", sourceEventId: "t1", occurredAt: new Date(100).toISOString(), parentSpanId: "missing" });
  const out = projectTrace([tool, first, first, tool]);
  assert.deepEqual(out, projectTrace([first, tool]));
  assert.deepEqual(out.gaps, [{ from: 2, to: 3 }]);
  assert.deepEqual(projectTrace([first, tool], 3).gaps, [{ from: 2, to: 3 }]);
  assert.equal(out.ts, tool.ts);
  assert.equal(out.spans[1]?.startedAt, tool.occurredAt);
  assert.equal(out.spans[1]?.durationMs, undefined);
  assert.equal(out.spans.length, 2);
  assert.equal(projectTrace([tool]).status, "unknown");
  const retry = { ...tool, seq: 5, eventId: "e5" };
  assert.deepEqual(projectTrace([first, tool, retry]).spans, out.spans);
  assert.deepEqual(projectTrace([tool, event(2), event(3), first]).gaps, []);
  assert.throws(() => projectTrace([], -1), RangeError);
});

test("local, delivery, live and rollback use independent observations ordered by revision per node", () => {
  const observe = { kind: "observation", type: "observation.confirmed", nodeId: "site" } as const;
  const rows = [
    event(1, { type: "run.passed", status: "passed", local: "passed" }),
    event(2, { ...observe, spanId: "observe:a", revision: 2, status: "confirmed", live: "confirmed" }),
    event(3, { ...observe, spanId: "observe:b", revision: 3, status: "rolled_back", live: "rolled_back" }),
    event(4, { ...observe, spanId: "observe:c", revision: 1, status: "confirmed", live: "confirmed" }),
    event(5, { ...observe, spanId: "observe:b", revision: 2, status: "confirmed", live: "confirmed" }),
    event(6, { ...observe, spanId: "observe:d", nodeId: "receipt", revision: 1,
      status: "review", delivery: "review" }),
    event(7, { kind: "approval", spanId: "approval:receipt", type: "approval.confirmed",
      nodeId: "receipt", revision: 1, status: "confirmed", delivery: "confirmed" }),
  ];
  assert.equal(projectTrace(rows, 1).delivery, "unknown");
  assert.equal(projectTrace(rows, 1).live, "unknown");
  assert.equal(projectTrace(rows, 2).live, "confirmed");
  assert.equal(projectTrace(rows, 2).spans[1]?.superseded, undefined);
  assert.equal(projectTrace(rows, 6).delivery, "review");
  const result = projectTrace(rows);
  assert.equal(result.status, "passed");
  assert.equal(result.local, "passed");
  assert.equal(result.delivery, "confirmed");
  assert.equal(result.live, "rolled_back");
  assert.equal(result.spans[1]?.superseded, true);
  assert.equal(result.spans[2]?.status, "rolled_back");
  assert.equal(result.spans[3]?.superseded, true);
});

test("scope and span conflicts cannot relabel an earlier attempt", () => {
  const agent = { spanId: "agent:work", kind: "agent", type: "agent.started", attempt: 1 } as const;
  const rows = [event(1), event(2, { ...agent, parentSpanId: "run" }),
    event(3, { ...agent, parentSpanId: "alien" }),
    event(4, { ...agent, attempt: 2, status: "passed" }),
    event(5, { projectId: "other", status: "failed", local: "failed" })];
  const result = projectTrace(rows);
  assert.equal(result.spans[1]?.parentSpanId, "run");
  assert.equal(result.spans[1]?.status, "running");
  assert.equal(result.status, "running");
  assert.equal(result.local, "unknown");
  assert.deepEqual(result.issues, ["parent_conflict", "span_conflict", "scope_mismatch"]);
  assert.deepEqual(projectTrace(rows, 2).issues, []);
});

test("a duplicate cannot overwrite a blocked run and replay never infers expiry from wall time", () => {
  const open = event(1, { kind: "approval", spanId: "approval:release", type: "approval.requested", status: "waiting" });
  const expired = event(2, { kind: "approval", spanId: "approval:release", type: "approval.expired", status: "stale" });
  const root = event(3, { type: "run.blocked", status: "blocked", sourceEventId: "receipt" });
  const conflict = event(4, { type: "run.passed", sourceEventId: "receipt", status: "passed" });
  const rows = [open, expired, root, conflict];
  assert.equal(projectTrace(rows, 1).spans[0]?.status, "waiting");
  assert.equal(projectTrace(rows, 2).spans[0]?.status, "stale");
  const result = projectTrace(rows);
  assert.equal(result.status, "blocked");
  assert.equal(result.spans[1]?.endSeq, 3);
  assert.deepEqual(result.issues, ["event_conflict"]);
  assert.deepEqual(projectTrace([root, { ...root, status: "passed" }]).issues, ["sequence_conflict"]);
});

test("late heartbeats cannot reopen a terminal span without an explicit resume", () => {
  const rows = [
    event(1, { status: "failed", type: "run.failed", local: "failed" }),
    event(2, { type: "run.heartbeat", local: "passed" }),
    event(3, { type: "run.resumed" }),
  ];
  const previous = projectTrace(rows, 2);
  assert.equal(previous.status, "failed");
  assert.equal(previous.local, "failed");
  assert.equal(previous.spans[0]?.endSeq, 1);
  assert.deepEqual(previous.issues, ["late_after_end"]);
  assert.equal(projectTrace(rows).status, "running");
  assert.equal(projectTrace(rows).spans[0]?.endSeq, undefined);
});

test("a delayed receipt from another node cannot undo rollback or leak a future delivery", () => {
  const base = { type: "observation.changed", kind: "observation", workflowVersion: "original" } as const;
  const rows = [
    event(1, { status: "passed", type: "run.passed", workflowVersion: "original" }),
    event(2, { ...base, spanId: "observe:site", nodeId: "site", status: "rolled_back",
      revision: 1, progressRevision: 5, delivery: "pending", live: "rolled_back" }),
    event(3, { ...base, spanId: "observe:copy", nodeId: "copy", status: "confirmed",
      revision: 7, progressRevision: 4, delivery: "confirmed", live: "confirmed" }),
    event(4, { ...base, spanId: "observe:ship", nodeId: "ship", status: "confirmed",
      revision: 2, progressRevision: 6, delivery: "confirmed", live: "rolled_back" }),
  ];
  const prior = projectTrace(rows, 3);
  assert.equal(prior.delivery, "pending");
  assert.equal(prior.live, "rolled_back");
  assert.equal(prior.spans[0]?.workflowVersion, "original");
  assert.equal(projectTrace(rows, 1).live, "unknown");
  assert.equal(projectTrace(rows).delivery, "confirmed");
  assert.equal(projectTrace(rows).live, "rolled_back");
});

test("unresolved and cyclic references are reported only within the visible prefix", () => {
  const rows = [
    event(1, { kind: "tool", spanId: "a", parentSpanId: "b", links: ["b"] }),
    event(2, { kind: "tool", spanId: "b", parentSpanId: "a", previousSpanId: "a" }),
  ];
  assert.deepEqual(projectTrace(rows, 1).issues, ["missing_parent", "missing_dependency"]);
  assert.deepEqual(projectTrace(rows).issues, ["parent_cycle", "dependency_cycle"]);
  assert.deepEqual(projectTrace([event(1, { links: ["proof"] }),
    event(2, { kind: "artifact", spanId: "proof", parentSpanId: "run" })]).issues, []);
});

test("invalidated evidence cannot be reconfirmed by a late approval for the same span", () => {
  const review = { kind: "approval", nodeId: "site", revision: 2, spanId: "approval:site" } as const;
  const rows = [
    event(1, { ...review, type: "approval.requested", status: "review" }),
    event(2, { ...review, type: "approval.stale", reason: "upstream_changed", status: "stale" }),
    event(3, { ...review, type: "approval.approved", status: "confirmed", live: "confirmed" }),
  ];
  assert.equal(projectTrace(rows).spans[0]?.status, "stale");
  assert.equal(projectTrace(rows).live, "unknown");
});
