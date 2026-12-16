import type { ApprovalBinding } from "../state/signals.js";
import { appendTrace } from "../trace/store.js";
import { digest } from "../state/actions.js";
import type { RunProgress, RunReceipt, RunState, RunWait, SessionDetail, WorkOrder } from "../types.js";

export interface ApprovalRequest extends ApprovalBinding {
  status: "pending" | "approved" | "rejected" | "superseded" | "judged" | "compare" | "unavailable";
  relatedRunId?: string;
  source: "human" | "model" | "host" | "unknown";
  basis: string;
  scope: string;
  requestedAt: string;
  decidedAt?: string;
  expiresAt?: string;
  evidenceRef?: string;
}

export interface ApprovalDecision extends ApprovalBinding {
  source: "human";
  decision: "approve" | "reject";
  basis: string;
  scope: string;
  expiresAt: string;
}

// The receipt binds the exact input snapshot. No scope represents an external write.
export function approvalScope(wait: Pick<RunWait, "reason" | "nodeId">): string {
  switch (wait.reason) {
    case "node_review": return wait.nodeId ? "confirm-node:" + wait.nodeId : "";
    case "yellow_gate_approval": return "resume:yellow-gate";
    case "decision_gate_escalation": return "resume:intake";
    default: return "";
  }
}

export function validDecisionExpiry(value: unknown): value is string {
  return typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
    Date.parse(value) > Date.now() &&
    new Date(value.slice(0, 10) + "T00:00:00Z").toISOString().startsWith(value.slice(0, 10));
}

const keys = ["factoryId", "projectId", "runId", "receiptDigest", "reason", "nodeId", "approvalId", "scope"] as const;

function sameBinding(request: ApprovalRequest, other: ApprovalRequest | ApprovalDecision) {
  return keys.every(k => request[k] === other[k]);
}

export function validateApprovalDecision(request: ApprovalRequest, decision: ApprovalDecision): void {
  if (request.status !== "pending" || request.source !== "human" || !request.scope ||
      !request.receiptDigest || !sameBinding(request, decision) || decision.source !== "human" ||
      !["approve", "reject"].includes(decision.decision) ||
      typeof decision.basis !== "string" || !decision.basis.trim()) {
    throw new Error("Invalid or stale approval binding");
  }
  if (!validDecisionExpiry(decision.expiresAt) ||
      (request.expiresAt !== undefined && !(Date.parse(request.expiresAt) > Date.now()))) {
    throw new Error("Approval expired or missing a valid expiry");
  }
}

function pending(state: RunState, receiptDigest: string): ApprovalRequest | undefined {
  const wait = state.wait;
  if (!wait || !approvalScope(wait) || state.status !== "paused_for_approval") return;
  return {
    factoryId: state.factoryId ?? "", projectId: state.projectId, runId: state.runId,
    receiptDigest, reason: wait.reason, approvalId: wait.approvalId, nodeId: wait.nodeId,
    scope: approvalScope(wait), requestedAt: wait.since, status: "pending", source: "human",
    basis: wait.reason + " / " + state.specId,
  };
}

function earliest(a?: string, b?: string) {
  return a && b ? (Date.parse(a) < Date.parse(b) ? a : b) : a ?? b;
}

export function recordApprovalRequest(state: RunState, receipt: RunReceipt, spec: WorkOrder): void {
  const request = pending(state, digest(receipt));
  if (!request) return;
  request.expiresAt = earliest(spec.governance?.approvalExpiresAt, spec.limits?.deadlineAt);
  const history = state.approvalHistory ??= [];
  if (!history.some(row => sameBinding(row, request))) history.push(request);
}

interface DecisionOptions {
  approvalBasis?: string;
  approvalEvidenceRef?: string;
  approvalExpiresAt?: string;
  expectedReceiptDigest?: string;
}

// Called inside the existing resume / rejection lock, before committing the state.
export function recordApprovalDecision(state: RunState, decision: ApprovalDecision["decision"], opts: DecisionOptions): void {
  if (state.wait?.reason === "dry_run_plan_only") return;
  const row = state.approvalHistory?.findLast(item => item.status === "pending");
  const current = pending(state, opts.expectedReceiptDigest ?? row?.receiptDigest ?? "");
  if (!current || (row && !sameBinding(row, current)) || (!row && state.approvalHistory?.length)) {
    throw new Error("Invalid or stale approval binding");
  }
  const expiresAt = earliest(row?.expiresAt, opts.approvalExpiresAt);
  if ((expiresAt !== undefined && !(Date.parse(expiresAt) > Date.now())) ||
      (opts.approvalExpiresAt !== undefined && !validDecisionExpiry(opts.approvalExpiresAt))) {
    throw new Error("Approval expired");
  }
  const evidenceRef = opts.approvalEvidenceRef;
  if (evidenceRef !== undefined && (decision !== "approve" || !opts.expectedReceiptDigest ||
      !opts.approvalExpiresAt || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(evidenceRef))) {
    throw new Error("Invalid host approval evidence");
  }
  if (!row) (state.approvalHistory ??= []).push(current);
  Object.assign(row ?? current, {
    status: decision === "approve" ? "approved" : "rejected",
    source: evidenceRef ? "host" : "human", evidenceRef, expiresAt,
    basis: evidenceRef ?? (opts.approvalBasis?.trim() || current.basis),
    decidedAt: new Date().toISOString(),
  });
}

// Emit only after saveRunState has committed the request or decision. Free-form
// basis, comment and permission text stay in the access-controlled approval record.
export function traceApproval(
  dir: string, state: RunState, action: "pending" | "approved" | "rejected" | "cancelled", waitSpanId: string
): void {
  const row = state.approvalHistory?.at(-1);
  if (!row || row.status !== (action === "cancelled" ? "pending" : action)) return;
  const spanId = "approval:" + digest([row.runId, row.receiptDigest, row.approvalId]).slice(0, 24);
  appendTrace(dir, {
    kind: "approval", type: action === "pending" ? "approval.requested" : "approval." + action,
    status: action === "pending" ? "waiting" : action === "approved" ? "confirmed" : action,
    parentSpanId: waitSpanId, spanId, sourceEventId: spanId + ":" + action,
    source: action === "pending" ? "engine" : row.source,
    occurredAt: action === "pending" ? row.requestedAt : row.decidedAt,
    nodeId: row.nodeId, inputDigest: row.receiptDigest || undefined,
    evidenceRefs: row.evidenceRef ? [row.evidenceRef] : undefined,
    reason: ["node_review", "yellow_gate_approval", "decision_gate_escalation"].includes(row.reason)
      ? row.reason : "approval",
  });
}

export function matchesWaitingReceipt(state: RunState, receipt: RunReceipt): boolean {
  return receipt.status === "paused_for_approval" && state.status === receipt.status &&
    receipt.factoryId === state.factoryId && receipt.projectId === state.projectId &&
    receipt.runId === state.runId && receipt.specId === state.specId &&
    receipt.wait !== undefined && receipt.wait.approvalId === state.wait?.approvalId &&
    receipt.wait.reason === state.wait?.reason && receipt.wait.nodeId === state.wait?.nodeId &&
    receipt.wait.since === state.wait?.since;
}

// A review confirms one observed event. It never resumes the run or writes to the target.
export function observationRequests(
  state: RunState, receipt: RunReceipt, progress: RunProgress, stale = false
): ApprovalRequest[] {
  const rows: ApprovalRequest[] = [];
  const hash = digest(receipt);
  if (state.runId !== receipt.runId || state.projectId !== receipt.projectId ||
      state.factoryId !== receipt.factoryId || state.specId !== receipt.specId) return rows;
  const latest = new Map(progress.observations.map(row => [row.event.nodeId, row]));
  for (const row of progress.observations) {
    const { confirmation, event } = row;
    if (!confirmation || event.runId !== state.runId) continue;
    const { nodeId, eventId, receiptDigest, evidenceRef } = event;
    const common = {
      factoryId: state.factoryId ?? "", projectId: state.projectId, runId: state.runId,
      nodeId, approvalId: eventId, receiptDigest, evidenceRef, reason: "observation_review",
      requestedAt: row.finishedAt ?? receipt.finishedAt,
    };
    const d = confirmation.decision;
    if (d) {
      rows.push({ ...common, scope: "advisory", source: "model", status: "judged",
        decidedAt: row.finishedAt, basis: [d.unitId, d.status, d.confidence ?? "unknown"].join(" / ") });
    }
    if (confirmation.status !== "review" && confirmation.source !== "human") continue;
    const node = receipt.executionNodes?.find(n => n.id === nodeId);
    const validTarget = event.kind === "delivery"
      ? node?.kind === "delivery" && event.target === node.target && event.status === "delivered"
      : node?.kind === "pipeline" && event.version === node.version && event.environment === node.environment &&
        (event.status === "succeeded" || (node.live && event.status === "live")) &&
        progress.pipeline?.some(p => p.nodeId === nodeId && p.status === "review" && p.evidenceRef === evidenceRef);
    const active = !stale && state.status === "passed" && receipt.status === "passed" &&
      progress.receiptDigest === hash && receiptDigest === hash && latest.get(nodeId) === row && validTarget;
    rows.push({
      ...common, scope: "review-observation:" + eventId + ":" + event.revision + ":" + evidenceRef,
      source: "human", basis: row.reviewBasis ?? [event.status, evidenceRef].join(" / "),
      status: confirmation.status === "review" ? (active ? "pending" : "superseded")
        : confirmation.status === "confirmed" ? "approved" : "rejected",
      decidedAt: row.reviewedAt, expiresAt: row.reviewExpiresAt,
    });
  }
  return rows;
}

export function waitingRequests(state: RunState, receipt: RunReceipt | null): ApprovalRequest[] {
  const receiptDigest = receipt ? digest(receipt) : "";
  const current = receipt && matchesWaitingReceipt(state, receipt) ? pending(state, receiptDigest) : undefined;
  const rows = (state.approvalHistory ?? []).map(row => ({ ...row }));
  for (const row of rows) {
    if (row.status === "pending" && (!current || !sameBinding(row, current))) row.status = "superseded";
  }
  // v0.4 waits have no history. Never reconstruct grants from a model or a completed run.
  if (current && !rows.length) rows.push(current);
  return rows;
}

export function approvalRequests(detail: SessionDetail): ApprovalRequest[] {
  const { state, receipt } = detail;
  const receiptDigest = receipt ? digest(receipt) : "";
  const rows = waitingRequests(state, receipt);
  const actions = detail.summary?.actions;
  if (actions && actions.kind !== "approval") {
    for (const row of rows) {
      if (row.status !== "pending") continue;
      row.status = actions.kind === "compare" ? "compare" : actions.kind === "superseded" ? "superseded" : "unavailable";
      row.relatedRunId = actions.relatedRunId;
    }
  }

  const context = {
    factoryId: state.factoryId ?? detail.summary.factoryId, projectId: state.projectId,
    runId: state.runId, receiptDigest, source: "model", status: "judged", scope: "advisory",
  } as const;
  for (const item of state.decisions ?? []) {
    rows.push({ ...context, requestedAt: item.createdAt, decidedAt: item.createdAt,
      reason: item.gateId ?? "intake", nodeId: "decision:intake",
      basis: [item.unitId, item.status, item.advice, ...item.matchedAdrIds].join(" / ") });
  }
  for (const [nodeId, confirmation] of Object.entries(state.confirmations ?? {})) {
    const d = confirmation.decision;
    if (!d) continue;
    rows.push({ ...context, nodeId, reason: "node_review", requestedAt: state.startedAt,
      basis: [d.unitId, d.status, d.confidence ?? "unknown"].join(" / ") });
  }
  if (receipt && detail.progress) {
    rows.push(...observationRequests(state, receipt, detail.progress, detail.evidenceStale));
  }
  return rows;
}
