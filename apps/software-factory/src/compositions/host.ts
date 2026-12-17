import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { observationVersion, resolveObservation, type ObservationAutonomy } from "../decision/observation.js";
import { validDecisionExpiry } from "../delivery/approvals.js";
import type { NodeQuery } from "../state/signals.js";
import type { NodeObservation } from "../types.js";
import { flowDigest, opaqueRef } from "./definition.js";
import type { FlowSessionHost } from "./session.js";
import type { FlowCapability, FlowNode, FlowRequest, FlowResult, FlowRun, FlowRunScope } from "./types.js";

export interface FlowApprovalBinding extends FlowRunScope {
  planDigest: string;
  inputDigest: string;
  action: FlowRequest["goal"];
}

export interface FlowApproval extends FlowApprovalBinding {
  decision: "approved" | "rejected";
  evidenceRef: string;
  expiresAt: string;
}

export interface FlowReviewBinding {
  baseSha: string;
  candidateDigest: string;
  authorId: string;
  reviewerId: string;
}

export interface FlowReleaseBinding {
  releaseId: string;
  targetPercent: number;
}

export type FlowObservation = NodeObservation & {
  review?: FlowReviewBinding & { decision: "approved" | "changes_requested" | "pending"; unresolved: number };
  delivery?: { contentDigest: string; receiptId: string; confirmedAt: string };
  release?: { releaseId: string; percent: number; runtimeEvidenceRef?: string };
  mergedSha?: string;
  outputs?: Record<string, string>;
  expiresAt?: string;
  reasonCode?: string;
  source?: "readback" | "simulation";
  synthetic?: boolean;
  mock?: boolean;
};

export interface FlowObserver {
  autonomy?: ObservationAutonomy;
  review?: FlowReviewBinding;
  delivery?: { contentDigest: string };
  release?: FlowReleaseBinding;
  contract: FlowCapability;
  node: NodeQuery["node"];
  queryNode: (query: NodeQuery & {
    nodePath: string;
    inputs: Record<string, string>;
    previousEvidenceRef?: string;
    signal: AbortSignal;
  }) => Promise<FlowObservation | undefined>;
}

/** Trusted, process-local bindings. Discovery and approval lookup read a local snapshot only. */
export interface CompositionHost {
  session?: FlowSessionHost;
  observers?: (request: FlowRequest) => Record<string, FlowObserver>;
  approval?: (binding: FlowApprovalBinding) => FlowApproval | undefined;
  confirmedExit?: (binding: FlowRunScope & { nodePath: string; leaseEpoch: number }) => boolean;
}

export function contractOf(observer: FlowObserver): FlowCapability {
  const { node, contract } = observer;
  if (!opaqueRef(node.id) || node.decisionGate || (contract.owner !== undefined && !opaqueRef(contract.owner)) ||
      (node.kind === "pipeline" ? !node.version || !node.environment : node.kind !== "delivery" || !node.target) ||
      (contract.proves === "live" && (node.kind !== "pipeline" || !node.live)) ||
      (contract.proves === "delivery" && node.kind !== "delivery") ||
      (contract.proves === "acceptance" && (node.kind !== "pipeline" || node.live))) {
    throw new Error("Incompatible readback binding");
  }
  const { review, delivery, release } = observer;
  const milestone = contract.milestone ?? (contract.proves === "live" ? "production" : contract.proves);
  if (milestone && (!["review", "merge", "artifact", "deployment", "acceptance", "delivery", "rollout", "production"].includes(milestone) ||
      (node.kind === "delivery") !== (milestone === "delivery") ||
      (node.kind === "pipeline" && Boolean(node.live) !== (milestone === "production")))) {
    throw new Error("Wrong observation kind for this milestone");
  }
  if (contract.proves && (contract.proves === "live" ? "production" : contract.proves) !== milestone) {
    throw new Error("Inconsistent milestone proof");
  }
  if (milestone === "review" && (node.kind !== "pipeline" || node.live || !review ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(review.baseSha) || !/^[a-f0-9]{64}$/.test(review.candidateDigest) ||
      node.version !== review.candidateDigest || review.authorId === review.reviewerId ||
      !opaqueRef(review.authorId) || !opaqueRef(review.reviewerId))) {
    throw new Error("Independent review binding required");
  }
  if (milestone === "delivery" && (node.kind !== "delivery" || !delivery || !/^[a-f0-9]{64}$/.test(delivery.contentDigest))) {
    throw new Error("Delivery content digest required");
  }
  if (milestone === "merge" && (node.kind !== "pipeline" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(node.version))) {
    throw new Error("Merge verification requires a pinned commit");
  }
  if ((milestone === "rollout" || milestone === "production") &&
      (!release || !opaqueRef(release.releaseId) || !Number.isFinite(release.targetPercent) ||
       release.targetPercent <= 0 || release.targetPercent > 100 ||
       node.kind !== "pipeline" || (milestone === "production") !== Boolean(node.live))) {
    throw new Error("Incompatible rollout or production binding");
  }
  const version = [node, contract.version, review, delivery, release];
  if (observer.autonomy !== undefined) {
    if (!observer.autonomy?.policy || (node.kind === "pipeline" && node.live) ||
        (milestone && ["review", "merge", "rollout", "production"].includes(milestone))) {
      throw new Error("Auto ADR requires an ordinary observation");
    }
    version.push(observationVersion(observer.autonomy));
  }
  return {
    ...contract, milestone,
    version: flowDigest(version),
    available: contract.available === true && typeof observer.queryNode === "function",
  };
}

export function approvalGap(binding: FlowApprovalBinding, proof?: FlowApproval): FlowResult | undefined {
  let code = "APPROVAL_REQUIRED";
  if (proof) {
    const { decision, evidenceRef, expiresAt, ...scope } = proof;
    if (flowDigest(scope) !== flowDigest(binding) || !opaqueRef(evidenceRef)) code = "APPROVAL_MISMATCH";
    else if (!validDecisionExpiry(expiresAt)) code = "APPROVAL_EXPIRED";
    else if (decision === "approved") return;
    else if (decision === "rejected") return {
      status: "failed", evidenceRef,
      issue: { code: "APPROVAL_REJECTED", owner: "approver", nextAction: "Review the decision and replan." },
    };
  }
  return { status: "waiting_approval", issue: {
    code, owner: "approver", nextAction: "Obtain a current approval for this exact run and input digest.",
  } };
}

export async function observe(run: FlowRun, leaf: FlowNode, observer: FlowObserver, signal: AbortSignal, timeoutSec: number): Promise<FlowResult> {
  const { factoryId, projectId, rootRunId: runId, revision } = run;
  const receiptDigest = run.plan.planDigest;
  const node = structuredClone(observer.node);
  const inputs: Record<string, string> = {};
  for (const [key, ref] of Object.entries(leaf.with)) {
    const [alias, port] = ref.split(".");
    const outputs = alias === "input" ? run.plan.request.inputs
      : run.nodes.find(n => n.nodePath === alias)?.attempts.at(-1)?.outputs;
    const value = outputs?.[port!];
    if (!opaqueRef(value)) throw new Error("Unresolved readback input");
    inputs[key] = value;
  }
  const eventId = randomUUID();
  const issue = (code: string, nextAction: string) => ({ code, owner: observer.contract.owner ?? "project", nextAction });
  const previousEvidenceRef = run.nodes.find(n => n.nodePath === leaf.nodePath)?.attempts.at(-1)?.observations?.at(-1)?.evidenceRef;
  const deadline = Date.now() + timeoutSec * 1000;
  const timer = new AbortController();
  const querySignal = AbortSignal.any([signal, timer.signal]);
  const timeout = setTimeout(() => timer.abort(), Math.min(timeoutSec * 1000, 2_147_483_647));
  let r: FlowObservation | undefined;
  try {
    querySignal.throwIfAborted();
    const stopped = new Promise<undefined>(resolve => querySignal.addEventListener("abort", () => resolve(undefined), { once: true }));
    r = await Promise.race([observer.queryNode({
      factoryId, projectId, runId, revision, receiptDigest, node: structuredClone(node), eventId,
      nodePath: leaf.nodePath, inputs, signal: querySignal, previousEvidenceRef,
    }), stopped]);
  } finally {
    clearTimeout(timeout);
  }
  if (!r || querySignal.aborted) return { status: "waiting_input", issue: issue(
    timer.signal.aborted ? "READBACK_TIMEOUT" : "READBACK_MISSING", "Wait for an authoritative receipt.",
  ) };
  const reason = typeof r.reasonCode === "string" && /^[A-Z][A-Z0-9_]{2,63}$/.test(r.reasonCode) &&
    opaqueRef(r.reasonCode) ? r.reasonCode : undefined;
  if (r.runId !== runId || r.revision !== revision || r.nodeId !== node.id || r.eventId !== eventId ||
      !opaqueRef(r.evidenceRef) || r.receiptDigest !== receiptDigest ||
      (node.kind === "delivery" ? r.kind !== "delivery" || node.target !== r.target :
        r.kind !== "pipeline" || node.version !== r.version || node.environment !== r.environment)) {
    return { status: "failed", issue: issue("BINDING_MISMATCH", "Recheck the run, target, version and receipt binding.") };
  }
  if (r.mock || r.synthetic || (r.source !== undefined && r.source !== "readback")) {
    return {
      status: "waiting_input", evidenceRef: "rejected-" + flowDigest([runId, leaf.nodePath, r.evidenceRef]),
      issue: issue("READBACK_REQUIRED", "Provide an authoritative, non-simulated readback."),
    };
  }
  const evidenceRef = r.evidenceRef;
  if (r.status === "unknown" || r.status === "running") {
    return { status: "waiting_input", evidenceRef, issue: issue(reason ?? (r.status === "running" ? "IN_PROGRESS" :
      node.kind === "delivery" ? "DELIVERY_UNCONFIRMED" : "READBACK_UNKNOWN"), "Wait for an authoritative readback.") };
  }
  const expected = node.kind === "delivery" ? "delivered" : node.live ? "live" : "succeeded";
  if (r.status !== expected) {
    return { status: "failed", evidenceRef, issue: { ...issue(
      reason ?? (r.status === "rolled_back" ? "ROLLED_BACK" : "OBSERVATION_FAILED"), "Check the target and refresh its readback."),
      expected, observed: ["succeeded", "failed", "live", "rolled_back", "delivered"].includes(r.status) ? r.status : "invalid",
    } };
  }
  const incomplete = (code: string, action: string): FlowResult => ({
    status: "waiting_input", evidenceRef, issue: issue(code, action),
  });
  if (leaf.milestone === "review") {
    if (!r.review) return incomplete("REVIEW_MISSING", "Read the independent review receipt.");
    const { decision, unresolved, ...binding } = r.review;
    if (!isDeepStrictEqual(binding, observer.review)) return incomplete("REVIEW_STALE", "Read the matching candidate and reviewer.");
    if (decision === "changes_requested") {
      return { status: "failed", evidenceRef, issue: issue("REVIEW_CHANGES", "Address the review on a new candidate.") };
    }
    if (decision !== "approved" || unresolved !== 0) return incomplete("REVIEW_OPEN", "Resolve outstanding review items.");
  }
  if (leaf.milestone === "merge" && (r.kind !== "pipeline" || r.mergedSha !== r.version)) {
    return incomplete("MERGE_UNCONFIRMED", "Verify the resulting commit on the target branch.");
  }
  if (leaf.milestone === "delivery") {
    const delivery = r.delivery;
    if (!delivery || delivery.contentDigest !== observer.delivery?.contentDigest || !opaqueRef(delivery.receiptId) ||
        typeof delivery.confirmedAt !== "string" || !/(?:Z|[+-]\d\d:\d\d)$/.test(delivery.confirmedAt) ||
        !(Date.parse(delivery.confirmedAt) <= Date.now())) {
      return incomplete("DELIVERY_UNCONFIRMED", "Verify the destination, exact report digest and acknowledgement.");
    }
  }
  if (leaf.milestone === "rollout" || leaf.milestone === "production") {
    const release = r.release;
    if (!release || release.releaseId !== observer.release?.releaseId || !Number.isFinite(release.percent) ||
        release.percent < observer.release.targetPercent || release.percent > 100) {
      return incomplete("ROLLOUT_INCOMPLETE", "Check the bound release and requested rollout percentage.");
    }
    if (leaf.milestone === "production" && !opaqueRef(release.runtimeEvidenceRef)) {
      return incomplete("RUNTIME_PROOF_MISSING", "Obtain a runtime observation of the intended version.");
    }
  }
  const fields = Object.keys(leaf.outputs);
  const outputs = r.outputs ?? (fields.length === 1 ? { [fields[0]!]: evidenceRef } : {});
  if (typeof outputs !== "object" || Array.isArray(outputs) || fields.length !== Object.keys(outputs).length || fields.some(key => !opaqueRef(outputs[key])) ||
      (r.expiresAt !== undefined && !validDecisionExpiry(r.expiresAt))) {
    return { status: "failed", evidenceRef, issue: issue("INVALID_RECEIPT", "Check required proof and validity.") };
  }
  const success: FlowResult = { status: "succeeded", evidenceRef, outputs: { ...outputs }, expiresAt: r.expiresAt };
  if (!observer.autonomy) return success;
  // Query correlation changes on every poll. The proof and the current attempt identify the decision.
  const { revision: _, eventId: __, ...proof } = r;
  return resolveObservation(observer.autonomy, run, leaf, success, flowDigest([proof, inputs]), signal, deadline);
}
