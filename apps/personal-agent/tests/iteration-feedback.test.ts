import test from "node:test";
import assert from "node:assert/strict";
import { digest } from "../../software-factory/dist/src/state/actions.js";
import { projectTrace } from "../../software-factory/dist/src/trace/project.js";
import type { TraceInput } from "../../software-factory/dist/src/trace/model.js";
import type { Task } from "../src/store.ts";
import { iterationFeedback } from "../src/iteration-feedback.ts";

function fixture(extra: TraceInput[] = []) {
  const scope = { factoryId: "f", projectId: "p", callerId: "private-caller" };
  const key = digest(["f", "p", scope.callerId, "private-id", 2]).slice(0, 40);
  const runId = "pa-" + key;
  const ids = { factoryId: "f", projectId: "p", runId, specId: runId, requirementId: "req-" + key,
    traceId: "trace:" + digest(["f", "p", runId]) };
  const receiptDigest = digest("receipt");
  const task: Task = { id: "t", goalId: "g", title: "private-title", owner: "sf", version: 1, dependsOn: [],
    status: "completed", delegation: { system: "sf", scope, requirementId: "private-id", revision: 2,
      idempotencyKey: "private-key", intent: { acceptance: [{ criterionId: "a" }] } },
    evidence: [{ criterionId: "a", runId, receiptDigest, local: { status: "passed", evidenceRef: digest("a") },
      delivery: { status: "unknown" }, live: { status: "unknown" } }] };
  const rows: TraceInput[] = [
    { kind: "run", type: "run.created", status: "running", spanId: "run" },
    ...extra,
    ...["build", "review"].flatMap((stage): TraceInput[] => [
      { kind: "agent", type: "agent.started", status: "running", stage, spanId: stage },
      { kind: "agent", type: "agent.passed", status: "passed", stage, spanId: stage },
    ]),
    { kind: "artifact", type: "receipt.written", status: "passed", spanId: "receipt", outputDigest: receiptDigest },
    { kind: "run", type: "run.passed", status: "passed", spanId: "run", local: "passed",
      evidenceRefs: ["receipt:" + receiptDigest], waitingMs: 42 },
  ];
  const ts = "2026-01-01T00:00:00Z";
  const events = rows.map((row, i) => ({ ...ids, source: "engine", eventId: String(i), seq: i + 1, ts, occurredAt: ts, ...row }));
  const coverage = { complete: true, pending: 0, legacy: false, gaps: [], issues: [], lastSeq: events.length };
  const summary = { ...ids, startedAt: ts, updatedAt: ts, coverage, status: "passed" as const, local: "passed",
    delivery: "unknown", live: "unknown" };
  return { task, detail: { summary, events, coverage, projection: projectTrace(events) } };
}

test("one build and one review are distinct work", () => {
  const { task, detail } = fixture();
  const result = iterationFeedback(task, detail);
  assert.equal(result.receipt, "matched");
  assert.deepEqual(result.metrics, { build: 1, review: 1, repair: 0, retry: 0, failures: 0, waitingMs: 42 });
  assert.deepEqual(result.candidates, []);
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test("reject unrelated scope, run, event or receipt", () => {
  const { task, detail } = fixture();
  const check = () => iterationFeedback(task, detail);
  detail.summary.projectId = "other";
  assert.throws(check, /trace_identity_mismatch/);
  detail.summary.projectId = "p";
  detail.events[1]!.runId = "forged";
  assert.throws(check, /trace_identity_mismatch/);
  detail.events[1]!.runId = detail.summary.runId;
  detail.events.at(-2)!.outputDigest = digest("other");
  assert.throws(check, /trace_receipt_mismatch/);
});

test("limited SDK event page cannot certify a complete projection", () => {
  const { task, detail } = fixture();
  detail.events.pop();
  const result = iterationFeedback(task, detail);
  assert.equal(result.coverage, "unknown");
  assert.equal(result.receipt, "unknown");
  assert.equal(result.metrics.build, null);
  assert.equal(result.candidates[0]?.kind, "coverage");
});

test("recovered failures and retries retain stable evidence without free text", () => {
  const { task, detail } = fixture([
    { kind: "agent", type: "agent.started", status: "running", stage: "repair", spanId: "repair" },
    { kind: "agent", type: "agent.failed", status: "failed", spanId: "repair", reason: "private" },
    { kind: "decision", type: "dispatch.retry", status: "confirmed", spanId: "decision", links: ["repair"] },
    { kind: "agent", type: "agent.started", status: "running", stage: "repair", spanId: "repair2", previousSpanId: "repair", links: ["decision"] },
    { kind: "agent", type: "agent.passed", status: "passed", stage: "repair", spanId: "repair2" },
  ]);
  const result = iterationFeedback(task, detail);
  assert.equal(result.metrics.failures, 1);
  assert.equal(result.metrics.retry, 1);
  assert.equal(result.metrics.repair, 2);
  assert.deepEqual(result, iterationFeedback(task, detail));
  assert.ok(result.candidates.some(c => c.evidenceSeq.includes(3) && c.retest.length && c.fingerprint));
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test("a retry decision is not execution and missing wait time is unknown", () => {
  const { task, detail } = fixture([
    { kind: "decision", type: "dispatch.retry", status: "confirmed", spanId: "decision" },
  ]);
  delete detail.events.at(-1)!.waitingMs;
  const result = iterationFeedback(task, detail);
  assert.equal(result.metrics.waitingMs, null);
  assert.equal(result.metrics.retry, 0);
  assert.deepEqual(result.candidates, []);
});

test("scope and revision determine run independently of claimed PA evidence", () => {
  const { task, detail } = fixture();
  assert.ok(task.delegation?.system === "sf");
  task.delegation.revision++;
  assert.throws(() => iterationFeedback(task, detail), /trace_identity_mismatch/);
  task.delegation.revision--;
  Object.assign(task.evidence[0]!, { runId: "pa-" + "a".repeat(40) });
  assert.throws(() => iterationFeedback(task, detail), /trace_identity_mismatch/);
});

test("a root must reference the PA receipt and pending coverage stays unknown", () => {
  const { task, detail } = fixture();
  detail.events.at(-1)!.evidenceRefs = ["receipt:" + digest("forged")];
  assert.throws(() => iterationFeedback(task, detail), /trace_receipt_mismatch/);
  detail.coverage.pending = 1;
  assert.equal(iterationFeedback(task, detail).coverage, "unknown");
});

test("passing SF trace without a matched PA receipt surfaces a reconciliation candidate, never a fresh build", () => {
  const { task, detail } = fixture();
  task.status = "blocked";
  task.exception = "needs_reconciliation";
  task.evidence = [];
  const result = iterationFeedback(task, detail);
  assert.equal(result.receipt, "unknown");
  assert.deepEqual(result.candidates.map(c => c.kind), ["receipt_gap"]);
  assert.deepEqual(result.candidates[0]?.evidenceSeq, [6, 7]);
  assert.ok(result.candidates[0]?.retest.includes("refresh_original_run"));
  assert.deepEqual(iterationFeedback(task, detail).candidates, result.candidates);
});

test("lost owner with an open tool span requires reconciliation before any further work", () => {
  const { task, detail } = fixture();
  task.status = "blocked";
  task.evidence = [];
  const events = detail.events.slice(0, 2);
  Object.assign(detail.coverage, { liveness: "unconfirmed", lastSeq: 2 });
  const result = iterationFeedback(task, { ...detail, events, projection: projectTrace(events) });
  assert.equal(result.coverage, "unknown");
  assert.equal(result.metrics.build, null);
  assert.equal(result.candidates[0]?.kind, "owner_unconfirmed");
  assert.ok(result.candidates[0]?.retest.includes("reconcile_original_worker"));
});
