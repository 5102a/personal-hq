import { finalVisualNode, readVisual, visualProgress, type VisualHost, type VisualRecord } from "../delivery/visual.js";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertDeliveryTarget, type TargetContext } from "../delivery/target.js";
import { confirmExecutionNode, nodePolicyDigest } from "../engine/execution-nodes.js";
import { loadRunState, writeJsonAtomic } from "../engine/gate.js";
import type {
  FactoryConfig, Intervention, NodeConfirmation, NodeObservation, RunProgress, RunReceipt, RunState,
} from "../types.js";
import { observationRequests, sameBinding, validateApprovalDecision, type ApprovalDecision } from "../delivery/approvals.js";
import type { TraceEvent, TraceInput } from "../trace/model.js";
import { appendTrace, freezeLegacyBeforeMutation, readTrace } from "../trace/store.js";
import { authorizationRequest, claimApproval, strictApproval, verifyAuthorization } from "./authorization.js";
import { claim, digest } from "./actions.js";

export interface TraceOutbox {
  traceOutbox?: { events: TraceInput[]; checksum: string };
}

type History = Pick<RunProgress, "observations" | "interventions"> & TraceOutbox & { visualHistory?: VisualRecord[] };

function seal(state: RunState, events: TraceInput[]) {
  return digest([state.factoryId, state.projectId, state.runId, events]);
}

// The outbox and business change share a single atomic rename. Acknowledgement
// lives in Trace itself, so recovery never rewrites the business files.
export function stageTrace(box: TraceOutbox, state: RunState, inputs: TraceInput[]) {
  // Do not silently re-sign a corrupt or foreign batch after a later mutation.
  let previous: TraceInput[];
  try { previous = outboxEvents(box, state); }
  catch { return; }
  const events = [...previous, ...inputs.map(input => ({
    ...input, occurredAt: input.occurredAt ?? new Date().toISOString(),
  }))];
  box.traceOutbox = { events, checksum: seal(state, events) };
}

export function outboxEvents(box: TraceOutbox, state: RunState): TraceInput[] {
  const batch = box.traceOutbox;
  if (!batch) return [];
  if (!Array.isArray(batch.events) || batch.checksum !== seal(state, batch.events)) {
    throw new Error("Invalid business trace outbox");
  }
  return batch.events;
}

export function missingTrace(events: TraceInput[], journal: readonly TraceEvent[]) {
  const seen = new Set(journal.map(e => e.source + "/" + e.sourceEventId));
  return events.filter(e => !seen.has(e.source + "/" + e.sourceEventId));
}

// Prune acknowledged events only in memory. The next normal transaction
// compacts this outbox; duplicates and daemon recovery do not modify business state.
export function flushTrace(dir: string, box: TraceOutbox, state: RunState, committed = false) {
  if (!box.traceOutbox) return;
  try {
    let events = outboxEvents(box, state);
    if (!committed) events = missingTrace(events, readTrace(dir).events);
    const pending = events.filter(event => !appendTrace(dir, event));
    if (pending.length) box.traceOutbox = { events: pending, checksum: seal(state, pending) };
    else delete box.traceOutbox;
  } catch {
    // The committed outbox stays available for recovery.
  }
}

export function history(dir: string): History {
  const file = path.join(dir, "progress.json");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { observations: [], interventions: [] };
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("Untrusted observation history");
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(data?.observations) || !Array.isArray(data.interventions) ||
      data.observations.some((row: History["observations"][number]) => !row?.event)) throw new Error("Invalid observation history");
  return data;
}

// Corrupt progress cannot hide a running owner or free its slot. Mutations always read strict history.
function visibleHistory(dir: string): History {
  try { return history(dir); }
  catch { return { observations: [], interventions: [] }; }
}

export function interventionCount(dir: string, state: RunState, data = visibleHistory(dir)): number {
  return (state.operatorActions?.length ?? 0) + data.interventions.length +
    (data.visualHistory?.filter(row => row.decision).length ?? 0) +
    data.observations.filter(o => o.confirmation?.source === "human" && o.confirmation.status !== "review").length;
}

export function runProgress(dir: string, state: RunState, receipt: RunReceipt | null): RunProgress {
  return projectProgress(dir, state, receipt, visibleHistory(dir));
}

function projectProgress(dir: string, state: RunState, receipt: RunReceipt | null, data: History): RunProgress {
  const receiptDigest = receipt ? digest(receipt) : undefined;
  const latest = new Map(data.observations.filter(o => o.event.receiptDigest === receiptDigest && o.event.runId === state.runId)
    .map(o => [o.event.nodeId, o]));
  const nodes = state.executionNodes ?? [];
  const delivery = nodes.filter(n => n.kind === "delivery").map(n => {
    const row = latest.get(n.id);
    return row?.event.kind === "delivery" && row.event.target === n.target ? row : undefined;
  });
  const progress: RunProgress = {
    observations: data.observations, interventions: data.interventions, receiptDigest, interventionCount: interventionCount(dir, state, data),
    delivery: !delivery.length ? "unknown"
      : delivery.some(o => o?.event.status === "failed" || o?.confirmation?.status === "rejected") ? "failed"
      : delivery.some(o => o?.confirmation?.status === "review") ? "review"
      : delivery.every(o => o?.event.status === "delivered" && o.confirmation?.status === "confirmed") ? "confirmed" : "pending",
    live: "unknown",
  };
  let previous = 0;
  let blocked = false;
  for (const node of nodes.filter(n => n.kind === "pipeline")) {
    const pipeline = progress.pipeline ??= [];
    const record = latest.get(node.id);
    if (blocked || !record || record.event.revision <= previous || record.event.kind !== "pipeline" ||
        record.event.version !== node.version || record.event.environment !== node.environment ||
        (record.event.status === "live" && !node.live)) {
      pipeline.push({ nodeId: node.id, status: blocked ? "blocked" : "waiting" });
      blocked = true;
      continue;
    }
    const { event, confirmation } = record;
    const missing = !confirmation && (event.status === "succeeded" || event.status === "live");
    pipeline.push({ nodeId: node.id, evidenceRef: event.evidenceRef,
      status: missing ? "unknown" : confirmation && confirmation.status !== "confirmed" ? confirmation.status : event.status });
    if (event.status === "failed" || confirmation?.status === "rejected") progress.live = "failed";
    if (event.status === "rolled_back") progress.live = "rolled_back";
    if (confirmation?.status === "review") progress.live = "review";
    if (confirmation?.status !== "confirmed" || !["succeeded", "live"].includes(event.status)) { blocked = true; continue; }
    if (node.live && event.status === "live") progress.live = "confirmed";
    previous = event.revision;
  }
  if (receipt?.targetProof && !nodes.some(node => node.kind === "pipeline" && node.live)) progress.live = "unknown";
  if (receipt?.visualAcceptance) {
    const visual = visualProgress(receipt, progress, data.visualHistory?.at(-1))!;
    progress.visualAcceptance = { ...visual };
    if (visual.required && receipt.status === "passed") {
      const current = (row: typeof delivery[number]) => visual.cleared && row?.visualDigest === visual.evidenceDigest;
      if (!visual.cleared || delivery.some(row => row && !current(row))) {
        if (progress.delivery !== "failed") progress.delivery = "review";
      }
      for (const node of nodes.filter(finalVisualNode)) {
        const step = progress.pipeline?.find(item => item.nodeId === node.id);
        if (step && !current(latest.get(node.id)) && !["failed", "rolled_back"].includes(step.status)) {
          step.status = "blocked";
          delete step.evidenceRef;
          if (progress.live === "confirmed") progress.live = "review";
        }
      }
    }
  }
  return progress;
}

function opaque(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(value);
}

function observationSpan(event: NodeObservation) {
  return "observe:" + digest(event.eventId).slice(0, 24);
}

function traceProgress(
  emit: (event: TraceInput) => void, row: RunProgress["observations"][number], before: RunProgress, after: RunProgress, review: boolean
) {
  const { event, confirmation } = row;
  const { nodeId, revision, evidenceRef, receiptDigest } = event;
  const spanId = observationSpan(event);
  const approvalId = "approval:" + spanId;
  const binding = { nodeId, revision, evidenceRefs: [evidenceRef], inputDigest: receiptDigest, outputDigest: digest(row) };
  // Per-node revision orders evidence, not the aggregate snapshot across nodes.
  // Both counts are monotonic in the committed history protected by progress.lock.
  const summary = {
    delivery: after.delivery, live: after.live,
    progressRevision: after.observations.length + after.interventionCount,
  };
  if (review) {
    const rejected = confirmation?.status === "rejected";
    emit({
      ...binding, ...summary, spanId: approvalId, parentSpanId: spanId, kind: "approval",
      type: rejected ? "approval.rejected" : "approval.approved", status: rejected ? "rejected" : "confirmed",
      source: row.authorization?.source ?? "human",
      evidenceRefs: row.authorization ? [evidenceRef, row.authorization.evidenceRef] : [evidenceRef],
      sourceEventId: approvalId + ":decision", reason: "observation_review", occurredAt: row.reviewedAt,
    });
    emit({
      ...binding, spanId, kind: "observation", type: "observation.reviewed",
      status: rejected ? "rejected" : "confirmed", source: "progress", sourceEventId: spanId + ":reviewed",
      reason: event.kind, occurredAt: row.reviewedAt,
    });
  } else {
    const status = confirmation?.status ?? (event.status === "failed" || event.status === "rolled_back" ||
      event.status === "running" ? event.status : "unknown");
    emit({
      ...binding, ...summary, spanId, kind: "observation", type: "observation." + event.status, status,
      source: "progress", sourceEventId: spanId + ":observed", occurredAt: row.finishedAt,
      reason: event.kind,
    });
    if (status === "review") emit({
      ...binding, parentSpanId: spanId, spanId: approvalId, kind: "approval", type: "approval.requested",
      source: "progress", sourceEventId: approvalId + ":request", reason: "observation_review",
      status: "review", occurredAt: row.finishedAt,
    });
  }

  // A newer upstream observation can invalidate a different node without
  // generating a fresh event for it. Preserve the original evidence history.
  for (const prior of before.pipeline ?? []) {
    if (prior.nodeId === nodeId || !prior.evidenceRef) continue;
    const now = after.pipeline?.find(p => p.nodeId === prior.nodeId);
    if (now?.status !== "blocked" && now?.status !== "waiting") continue;
    const old = before.observations.findLast(o =>
      o.event.receiptDigest === receiptDigest && o.event.nodeId === prior.nodeId);
    if (!old) continue;
    const oldSpanId = observationSpan(old.event);
    const stale = {
      source: "progress", nodeId: prior.nodeId, revision: old.event.revision,
      status: "stale", reason: "upstream_changed",
    } as const;
    emit({
      ...stale, links: [spanId], kind: "observation", type: "observation.stale", spanId: oldSpanId,
      sourceEventId: oldSpanId + ":stale:" + spanId,
    });
    if (prior.status === "review") emit({
      ...stale, links: [spanId], kind: "approval", type: "approval.stale", spanId: "approval:" + oldSpanId,
      sourceEventId: "approval:" + oldSpanId + ":stale:" + spanId,
    });
  }
}

export type ProgressUpdate =
  | { visual: VisualHost; recheck: () => Promise<void> }
  | { observation: NodeObservation; startedAt?: string; signalSpanId?: string }
  | { intervention: Intervention }
  | { review: { eventId: string; decision: "confirm" | "reject"; approval?: ApprovalDecision } };

// A host can spend seconds reading screenshots. Do not hold progress.lock across that I/O.
async function queryVisual(dir: string, update: Extract<ProgressUpdate, { visual: VisualHost }>) {
  const state = loadRunState(dir);
  const receipt: RunReceipt = JSON.parse(fs.readFileSync(path.join(dir, "receipt.json"), "utf8"));
  if (state.status !== "passed" || receipt.status !== "passed" || !receipt.visualAcceptance?.required ||
      !state.visualPolicy || receipt.runId !== state.runId || receipt.specId !== state.specId ||
      receipt.factoryId !== state.factoryId || receipt.projectId !== state.projectId ||
      receipt.requirementId !== state.requirementId) throw new Error("No matching visual gate");
  const data = history(dir);
  const current = projectProgress(dir, state, receipt, data);
  const prior = data.visualHistory?.at(-1);
  const expected = digest([current.receiptDigest, current.observations, prior]);
  const row = await readVisual(receipt, current, update.visual, prior);
  await update.recheck();
  return { expected, row };
}

export async function updateProgress(dir: string, config: FactoryConfig, update: ProgressUpdate, context?: TargetContext) {
  const readback = "visual" in update ? await queryVisual(dir, update) : undefined;
  const unlock = "review" in update ? claimApproval(dir, "progress") : claim(path.join(dir, "progress.lock"));
  try {
    const state = loadRunState(dir);
    const data = history(dir);
    flushTrace(dir, data, state);
    const batch: TraceInput[] = [];
    if ("intervention" in update) {
      const { id, kind } = update.intervention;
      if (!opaque(id) || !["clarification", "unblock", "retry", "other"].includes(kind)) {
        throw new Error("Invalid intervention");
      }
      const prior = data.interventions.find(i => i.id === id);
      if (prior && prior.kind !== kind) throw new Error("Conflicting intervention");
      if (prior) return;
      freezeLegacyBeforeMutation(dir);
      data.interventions.push({ id, kind });
      const spanId = "intervention:" + digest(id).slice(0, 24);
      batch.push({
        spanId, parentSpanId: "run", source: "human", sourceEventId: spanId,
        kind: "intervention", type: "intervention.recorded", status: "confirmed", reason: kind,
      });
    } else {
      const receipt: RunReceipt = JSON.parse(fs.readFileSync(path.join(dir, "receipt.json"), "utf8"));
      if (state.status !== "passed" || receipt.status !== "passed" || receipt.runId !== state.runId) {
        throw new Error("A completed local run is required");
      }
      await assertDeliveryTarget(dir, state, receipt, context);
      const before = projectProgress(dir, state, receipt, data);
      const hash = digest(receipt);
      if ("visual" in update) {
        const prior = data.visualHistory?.at(-1);
        if (!readback || readback.expected !== digest([hash, before.observations, prior])) {
          throw new Error("Stale visual readback. Query the current deployment again.");
        }
        const { row } = readback;
        if (prior && (isDeepStrictEqual(prior, row) || (row.error && row.evidenceDigest === prior.evidenceDigest))) return;
        (data.visualHistory ??= []).push(row);
        const after = projectProgress(dir, state, receipt, data);
        const visual = after.visualAcceptance!;
        const spanId = "visual:" + data.visualHistory.length;
        stageTrace(data, state, [{
          spanId, parentSpanId: "run", nodeId: "visual-acceptance", sourceEventId: spanId,
          kind: row.decision ? "approval" : "observation", source: row.decision ? "human" : "progress",
          type: "visual." + visual.status, reason: visual.reason, inputDigest: row.evidenceDigest,
          delivery: after.delivery, live: after.live, progressRevision: after.observations.length + after.interventionCount,
          status: visual.cleared ? "confirmed" : visual.status === "blocked" ? "blocked" : "waiting",
        }]);
        writeJsonAtomic(path.join(dir, "progress.json"), data);
        flushTrace(dir, data, state, true);
        return;
      }
      let changed: RunProgress["observations"][number];
      if ("review" in update) {
        const { eventId, decision } = update.review;
        const row = data.observations.find(o => o.event.eventId === eventId);
        if (!row || row.event.receiptDigest !== hash ||
            data.observations.findLast(o => o.event.nodeId === row.event.nodeId) !== row ||
            !["confirm", "reject"].includes(decision)) throw new Error("Invalid or stale review");
        const target = receipt.executionNodes?.find(n => n.id === row.event.nodeId);
        if (target && finalVisualNode(target) && before.visualAcceptance?.required &&
            (!before.visualAcceptance.cleared || row.visualDigest !== before.visualAcceptance.evidenceDigest)) {
          throw new Error("Visual acceptance required");
        }
        const { approval } = update.review;
        if (strictApproval(state, config)) state.approvalProvenance = "strict";
        if (state.approvalProvenance === "strict" && !approval?.grantRef) throw new Error("Verified observation authorization required");
        if (approval) {
          const requests = observationRequests(state, receipt, before);
          const prior = requests.find(item => item.approvalId === eventId && item.authorization);
          if (prior && prior.authorization?.grantRef === approval.grantRef && sameBinding(prior, approval) &&
              (decision === "confirm" ? "approve" : "reject") === approval.decision &&
              prior.status === (decision === "confirm" ? "approved" : "rejected")) return;
          const request = requests
            .find(item => item.approvalId === eventId && item.status === "pending");
          if (!request || (decision === "confirm") !== (approval.decision === "approve")) {
            throw new Error("Invalid or stale observation approval");
          }
          request.requestDigest = authorizationRequest(state, request).requestDigest;
          validateApprovalDecision(request, approval);
          row.authorization = verifyAuthorization(dir, state, request, approval.decision, approval.grantRef);
          row.reviewBasis = row.authorization?.evidenceRef ?? approval.basis?.trim();
          row.reviewExpiresAt = row.authorization?.expiresAt ?? approval.expiresAt;
        }
        const status = decision === "confirm" ? "confirmed" : "rejected";
        if (row.confirmation?.status !== "review") {
          if (row.confirmation?.source === "human" && row.confirmation.status === status) return;
          throw new Error("Node is not waiting for review");
        }
        freezeLegacyBeforeMutation(dir);
        row.reviewedAt = new Date().toISOString();
        row.confirmation = { ...row.confirmation, status, source: "human" };
        changed = row;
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
        const gated = finalVisualNode(node) && before.visualAcceptance?.required;
        if (gated && !before.visualAcceptance?.cleared && ["delivered", "succeeded", "live"].includes(e.status)) {
          throw new Error("Visual acceptance required");
        }
        const prior = data.observations.find(o => o.event.eventId === e.eventId);
        if (prior) {
          if (!isDeepStrictEqual(prior.event, e)) throw new Error("Conflicting observation");
          return;
        }
        const latest = data.observations.findLast(o => o.event.nodeId === e.nodeId);
        if (latest && latest.event.revision >= e.revision) throw new Error("Stale observation revision");
        freezeLegacyBeforeMutation(dir);
        const spanId = observationSpan(e);
        appendTrace(dir, {
          kind: "observation", type: "observation.received", status: "running", spanId,
          parentSpanId: update.signalSpanId ?? "run", source: "progress", sourceEventId: spanId + ":received",
          nodeId: e.nodeId, revision: e.revision, inputDigest: hash, occurredAt: startedAt, reason: e.kind,
        });
        const positive = e.status === "delivered" || e.status === "succeeded" || e.status === "live";
        let confirmation: NodeConfirmation | undefined;
        if (positive) {
          confirmation = node.decisionGate && state.nodePolicyDigest !== nodePolicyDigest(config)
            ? { status: "review", source: "human" }
            : await confirmExecutionNode(node, config, e, {
                runDir: dir, parentSpanId: spanId, nodeId: e.nodeId, attempt: e.revision,
              });
        }
        if (node.decisionGate) await assertDeliveryTarget(dir, state, receipt, context);
        changed = { event: e, confirmation, startedAt, finishedAt: new Date().toISOString() };
        if (gated && before.visualAcceptance?.cleared) changed.visualDigest = before.visualAcceptance.evidenceDigest;
        data.observations.push(changed);
      }
      traceProgress(event => batch.push(event), changed, before, projectProgress(dir, state, receipt, data), "review" in update);
    }
    stageTrace(data, state, batch);
    writeJsonAtomic(path.join(dir, "progress.json"), data);
    flushTrace(dir, data, state, true);
  } finally {
    unlock();
  }
}
