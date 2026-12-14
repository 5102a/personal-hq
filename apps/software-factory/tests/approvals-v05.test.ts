import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  approvalRequests, recordApprovalDecision, recordApprovalRequest, validateApprovalDecision,
  type ApprovalDecision,
} from "../src/delivery/approvals.js";
import { digest } from "../src/state/actions.js";
import { runProgress, updateProgress } from "../src/state/progress.js";
import { dispatchSignal, type SessionSignal, type SignalHost } from "../src/state/signals.js";
import type { FactoryConfig, RunReceipt, RunState, SessionDetail, WorkOrder } from "../src/types.js";

const future = () => new Date(Date.now() + 120_000).toISOString();
const expired = new Date(0).toISOString();

function fixture() {
  const state = {
    runId: "run", projectId: "project", factoryId: "factory", specId: "spec", startedAt: expired,
    status: "paused_for_approval",
    wait: { reason: "node_review", nodeId: "review", since: expired, approvalId: "one", gaps: [] },
  } as unknown as RunState;
  const receipt = { ...state, kind: "RunReceipt" } as unknown as RunReceipt;
  const expiresAt = future();
  recordApprovalRequest(state, receipt, { governance: { approvalExpiresAt: expiresAt } } as WorkOrder);
  const request = state.approvalHistory![0]!;
  const decision: ApprovalDecision = {
    ...request, source: "human", decision: "approve", basis: "reviewed the plan", expiresAt,
  };
  return { state, receipt, request, decision };
}

test("human decisions bind every target field and expire without consuming the wait", () => {
  const { request, decision, state } = fixture();
  validateApprovalDecision(request, decision);
  for (const field of ["factoryId", "projectId", "runId", "receiptDigest", "reason", "nodeId",
    "approvalId", "scope", "source", "decision"]) {
    assert.throws(() => validateApprovalDecision(request, { ...decision, [field]: "model" }), /binding/);
  }
  for (const expiresAt of [expired, "2099-01-01T00:00:00", "2099-02-29T00:00:00Z", "invalid"]) {
    assert.throws(() => validateApprovalDecision(request, { ...decision, expiresAt }), /expired/);
  }
  assert.throws(() => recordApprovalDecision(state, "approve", { expectedReceiptDigest: "changed" }), /binding/);
  request.expiresAt = expired;
  assert.throws(() => validateApprovalDecision(request, decision), /expired/);
  assert.throws(() => recordApprovalDecision(state, "reject", {}), /expired/);
  assert.equal(request.status, "pending");
});

test("restart preserves human history, a separate model assessment and the next pending request", () => {
  const { state, receipt, decision, request } = fixture();
  state.confirmations = { review: { source: "human", status: "confirmed",
    decision: { unitId: "judge", callsUsed: 1, status: "review", confidence: 0.52 } } };
  recordApprovalDecision(state, "approve", { approvalBasis: decision.basis });
  assert.throws(() => validateApprovalDecision(request, decision), /binding/);
  assert.throws(() => recordApprovalDecision(state, "approve", {}), /binding/);
  state.wait = { reason: "yellow_gate_approval", approvalId: "two", since: future(), gaps: [] };
  receipt.wait = state.wait;
  recordApprovalRequest(state, receipt, {} as WorkOrder);
  recordApprovalRequest(state, receipt, {} as WorkOrder);
  const detail = JSON.parse(JSON.stringify({ state, receipt })) as SessionDetail;
  const rows = approvalRequests(detail);
  assert.deepEqual(rows.map(r => [r.source, r.status]),
    [["human", "approved"], ["human", "pending"], ["model", "judged"]]);
  assert.equal(rows[0]?.basis, decision.basis);
  assert.throws(() => validateApprovalDecision(rows[1]!, decision), /binding/);
  assert.throws(() => validateApprovalDecision(rows[2]!, decision), /binding/);
  recordApprovalDecision(state, "reject", { approvalBasis: "needs changes" });
  assert.equal(state.approvalHistory![1]?.status, "rejected");
  delete detail.state.approvalHistory;
  assert.equal(approvalRequests(detail)[0]?.approvalId, "two");
  detail.state.status = "cancelled";
  assert.equal(approvalRequests(detail).some(r => r.status === "pending"), false);
});

test("legacy mismatched receipts and previews do not become actionable", () => {
  const { state, receipt } = fixture();
  delete state.approvalHistory;
  const session = { state, receipt } as SessionDetail;
  for (const patch of [{ projectId: "other" }, { runId: "other" },
    { wait: { ...state.wait!, nodeId: "other" } }, { wait: undefined }]) {
    assert.deepEqual(approvalRequests({ ...session, receipt: { ...receipt, ...patch } }), []);
  }
  state.wait!.reason = "dry_run_plan_only";
  assert.deepEqual(approvalRequests(session), []);
});

test("host proof cannot change scope or pass off a model vote, legacy proof stays local and deduplicates", async t => {
  const { state, receipt, request } = fixture();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-approval-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
  fs.writeFileSync(path.join(dir, "receipt.json"), JSON.stringify(receipt));
  const signal: SessionSignal = { trigger: "approval", eventId: "grant", factoryId: "factory",
    runId: "run", receiptDigest: request.receiptDigest };
  let calls = 0;
  const send = (eventId: string, change: Record<string, unknown>) =>
    dispatchSignal(dir, {} as FactoryConfig, { ...signal, eventId }, {
      readApproval: async ({ scope, ...legacy }) => {
        assert.equal(scope, request.scope);
        return { ...legacy, decision: "approved", expiresAt: future(), evidenceRef: "proof", ...change };
      },
    } as SignalHost, async opts => {
      calls++;
      recordApprovalDecision(state, "approve", opts);
      return { factoryId: "factory", sessionId: "run", status: "running" };
    });
  await assert.rejects(send("bad-scope", { scope: "publish" }), /binding/);
  await assert.rejects(send("bad-source", { source: "model" }), /binding/);
  assert.equal((await send("grant", {})).outcome, "resumed");
  assert.equal((await send("grant", {})).outcome, "duplicate");
  assert.equal(calls, 1);
  assert.equal(request.source, "host");
  assert.equal(request.evidenceRef, "proof");
  assert.equal(request.scope, "confirm-node:review");
});

test("observation review rechecks the latest event, upstream revision, scope and expiry under lock", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-review-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { state, receipt } = fixture();
  delete state.wait;
  delete state.approvalHistory;
  delete receipt.wait;
  state.status = receipt.status = "passed";
  state.executionNodes = receipt.executionNodes = [
    { id: "build", kind: "pipeline", environment: "test", version: "1" },
    { id: "prod", kind: "pipeline", environment: "prod", version: "1", live: true },
    { id: "delivery", kind: "delivery", target: "inbox" },
  ];
  const receiptDigest = digest(receipt);
  const baseEvent = { runId: state.runId, receiptDigest, evidenceRef: "proof", revision: 2 };
  const model = { status: "review", source: "model",
    decision: { unitId: "judge", status: "review", confidence: 0.6, callsUsed: 1 } };
  const upstream = { event: { ...baseEvent, revision: 1, eventId: "first", nodeId: "build", kind: "pipeline",
    status: "succeeded", environment: "test", version: "1" }, confirmation: { status: "confirmed", source: "evidence" } };
  const live = { event: { ...baseEvent, eventId: "live", nodeId: "prod", kind: "pipeline",
    status: "live", environment: "prod", version: "1" }, confirmation: model };
  const delivery = { event: { ...baseEvent, eventId: "delivery", nodeId: "delivery",
    kind: "delivery", status: "delivered", target: "inbox" }, confirmation: model };
  const write = (name: string, value: unknown) => fs.writeFileSync(path.join(dir, name + ".json"), JSON.stringify(value));
  write("state", state);
  write("receipt", receipt);
  const data = { observations: [upstream, live, delivery], interventions: [] };
  write("progress", data);
  const read = (evidenceStale = false) => approvalRequests({
    state, receipt, progress: runProgress(dir, state, receipt), evidenceStale,
  } as SessionDetail);
  assert.equal(read(true).some(r => r.status === "pending"), false);
  const rows = read();
  assert.equal(rows.filter(r => r.status === "judged").length, 2);
  assert.equal(rows.filter(r => r.status === "pending").length, 2);
  const request = rows.find(r => r.status === "pending" && r.nodeId === "prod")!;
  const approval: ApprovalDecision = { ...request, decision: "approve", source: "human",
    basis: "verified receipt", expiresAt: future() };
  const submit = (change: Partial<ApprovalDecision> = {}) => updateProgress(dir, {} as FactoryConfig,
    { review: { eventId: "live", decision: "confirm", approval: { ...approval, ...change } } });
  await assert.rejects(submit({ expiresAt: expired }), /expired/);
  await assert.rejects(submit({ scope: "publish" }), /binding/);
  await assert.rejects(submit({ receiptDigest: "stale" }), /binding/);
  write("progress", { ...data, observations: [...data.observations,
    { ...upstream, event: { ...upstream.event, revision: 3, eventId: "next" } }] });
  await assert.rejects(submit(), /stale/);
  write("progress", { ...data, observations: [...data.observations,
    { ...live, event: { ...live.event, revision: 3, eventId: "new-live" } }] });
  await assert.rejects(submit(), /stale/);
  write("progress", data);
  await submit();
  await assert.rejects(submit(), /stale/);
  const result = read().find(r => r.status === "approved");
  assert.equal(result?.source, "human");
  assert.equal(result?.basis, approval.basis);
  assert.equal(result?.expiresAt, approval.expiresAt);
  assert.equal(runProgress(dir, state, receipt).interventionCount, 1);
});
