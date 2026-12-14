import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { confirmExecutionNode, nodePolicyDigest } from "../engine/execution-nodes.js";
import { loadRunState, writeJsonAtomic } from "../engine/gate.js";
import type {
  FactoryConfig, Intervention, NodeConfirmation, NodeObservation, RunProgress, RunReceipt, RunState,
} from "../types.js";
import { observationRequests, validateApprovalDecision, type ApprovalDecision } from "../delivery/approvals.js";
import { claim, digest } from "./actions.js";

type History = Pick<RunProgress, "observations" | "interventions">;

function history(dir: string): History {
  const file = path.join(dir, "progress.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { observations: [], interventions: [] };
}

export function interventionCount(dir: string, state: RunState, data = history(dir)): number {
  return (state.operatorActions?.length ?? 0) + data.interventions.length +
    data.observations.filter(o => o.confirmation?.source === "human" && o.confirmation.status !== "review").length;
}

export function runProgress(dir: string, state: RunState, receipt: RunReceipt | null): RunProgress {
  const data = history(dir);
  const receiptDigest = receipt ? digest(receipt) : undefined;
  const latest = new Map(data.observations.filter(o => o.event.receiptDigest === receiptDigest)
    .map(o => [o.event.nodeId, o]));
  const nodes = state.executionNodes ?? [];
  const delivery = nodes.filter(n => n.kind === "delivery").map(n => latest.get(n.id));
  const progress: RunProgress = {
    ...data, receiptDigest, interventionCount: interventionCount(dir, state, data),
    delivery: !delivery.length ? "unknown"
      : delivery.some(o => o?.event.status === "failed" || o?.confirmation?.status === "rejected") ? "failed"
      : delivery.some(o => o?.confirmation?.status === "review") ? "review"
      : delivery.every(o => o?.confirmation?.status === "confirmed") ? "confirmed" : "pending",
    live: "unknown",
  };
  let previous = 0;
  let blocked = false;
  for (const node of nodes.filter(n => n.kind === "pipeline")) {
    const pipeline = progress.pipeline ??= [];
    const record = latest.get(node.id);
    if (blocked || !record || record.event.revision <= previous) {
      pipeline.push({ nodeId: node.id, status: blocked ? "blocked" : "waiting" });
      blocked = true;
      continue;
    }
    const { event, confirmation } = record;
    pipeline.push({ nodeId: node.id, evidenceRef: event.evidenceRef,
      status: confirmation && confirmation.status !== "confirmed" ? confirmation.status : event.status });
    if (event.status === "failed" || confirmation?.status === "rejected") progress.live = "failed";
    if (event.status === "rolled_back") progress.live = "rolled_back";
    if (confirmation?.status === "review") progress.live = "review";
    if (confirmation?.status !== "confirmed") { blocked = true; continue; }
    if (node.live && event.status === "live") progress.live = "confirmed";
    previous = event.revision;
  }
  return progress;
}

function opaque(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(value);
}

export type ProgressUpdate =
  | { observation: NodeObservation; startedAt?: string }
  | { intervention: Intervention }
  | { review: { eventId: string; decision: "confirm" | "reject"; approval?: ApprovalDecision } };

export async function updateProgress(dir: string, config: FactoryConfig, update: ProgressUpdate) {
  const unlock = claim(path.join(dir, "progress.lock"));
  try {
    const state = loadRunState(dir);
    const data = history(dir);
    if ("intervention" in update) {
      const { id, kind } = update.intervention;
      if (!opaque(id) || !["clarification", "unblock", "retry", "other"].includes(kind)) {
        throw new Error("Invalid intervention");
      }
      const prior = data.interventions.find(i => i.id === id);
      if (prior && prior.kind !== kind) throw new Error("Conflicting intervention");
      if (!prior) data.interventions.push({ id, kind });
    } else {
      const receipt: RunReceipt = JSON.parse(fs.readFileSync(path.join(dir, "receipt.json"), "utf8"));
      if (state.status !== "passed" || receipt.status !== "passed" || receipt.runId !== state.runId) {
        throw new Error("A completed local run is required");
      }
      const hash = digest(receipt);
      if ("review" in update) {
        const { eventId, decision } = update.review;
        const row = data.observations.find(o => o.event.eventId === eventId);
        if (!row || row.event.receiptDigest !== hash ||
            data.observations.findLast(o => o.event.nodeId === row.event.nodeId) !== row ||
            !["confirm", "reject"].includes(decision)) throw new Error("Invalid or stale review");
        const { approval } = update.review;
        if (approval) {
          const request = observationRequests(state, receipt, runProgress(dir, state, receipt))
            .find(item => item.approvalId === eventId && item.status === "pending");
          if (!request || (decision === "confirm") !== (approval.decision === "approve")) {
            throw new Error("Invalid or stale observation approval");
          }
          validateApprovalDecision(request, approval);
          row.reviewBasis = approval.basis.trim();
          row.reviewExpiresAt = approval.expiresAt;
        }
        const status = decision === "confirm" ? "confirmed" : "rejected";
        if (row.confirmation?.status !== "review") {
          if (row.confirmation?.source === "human" && row.confirmation.status === status) return;
          throw new Error("Node is not waiting for review");
        }
        row.reviewedAt = new Date().toISOString();
        row.confirmation = { ...row.confirmation, status, source: "human" };
      } else {
        const startedAt = update.startedAt ?? new Date().toISOString();
        const e = structuredClone(update.observation);
        const node = receipt.executionNodes?.find(n => n.id === e.nodeId);
        if (e.runId !== state.runId || e.receiptDigest !== hash || !opaque(e.eventId) || !opaque(e.evidenceRef) ||
            !Number.isSafeInteger(e.revision) || e.revision < 1) throw new Error("Invalid evidence binding");
        if (node?.kind === "delivery" && e.kind === "delivery") {
          if (node.target !== e.target || !["unknown", "failed", "delivered"].includes(e.status)) {
            throw new Error("Delivery target or status mismatch");
          }
        } else if (node?.kind === "pipeline" && e.kind === "pipeline") {
          if (node.version !== e.version || node.environment !== e.environment ||
              !["unknown", "running", "failed", "succeeded", "live", "rolled_back"].includes(e.status) ||
              (e.status === "live" && !node.live)) throw new Error("Pipeline version, environment or status mismatch");
        } else throw new Error("Unknown observation node");
        const allowed = ["eventId", "runId", "nodeId", "receiptDigest", "revision", "evidenceRef", "kind", "status",
          ...(e.kind === "delivery" ? ["target"] : ["version", "environment"])];
        if (Object.keys(e).some(k => !allowed.includes(k))) throw new Error("Unexpected evidence field");
        const prior = data.observations.find(o => o.event.eventId === e.eventId);
        if (prior) {
          if (!isDeepStrictEqual(prior.event, e)) throw new Error("Conflicting observation");
          return;
        }
        const latest = data.observations.findLast(o => o.event.nodeId === e.nodeId);
        if (latest && latest.event.revision >= e.revision) throw new Error("Stale observation revision");
        const positive = e.status === "delivered" || e.status === "succeeded" || e.status === "live";
        let confirmation: NodeConfirmation | undefined;
        if (positive) {
          confirmation = node.decisionGate && state.nodePolicyDigest !== nodePolicyDigest(config)
            ? { status: "review", source: "human" }
            : await confirmExecutionNode(node, config, e);
        }
        data.observations.push({ event: e, confirmation, startedAt, finishedAt: new Date().toISOString() });
      }
    }
    writeJsonAtomic(path.join(dir, "progress.json"), data);
  } finally {
    unlock();
  }
}
