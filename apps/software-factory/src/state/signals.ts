import { finalVisualNode } from "../delivery/visual.js";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { loadRunState, writeJsonAtomic } from "../engine/gate.js";
import { captureAuthorization } from "../delivery/approval-host.js";
import { strictApproval, type AuthorizationRequest, type HostApproval } from "./authorization.js";
import { assertDeliveryTarget, type TargetContext } from "../delivery/target.js";
import { approvalScope, matchesWaitingReceipt, validDecisionExpiry } from "../delivery/approvals.js";
import { StillWaiting } from "../engine/orchestrator.js";
import type { ResumeSessionOptions, StartSessionResult } from "../kernel/kernel.js";
import type { ExecutionNode, FactoryConfig, NodeObservation, RunReceipt, RunStatus } from "../types.js";
import { claim, digest } from "./actions.js";
import type { TraceEvent, TraceInput } from "../trace/model.js";
import { appendTrace, freezeLegacyBeforeMutation, pendingKeys, readTrace } from "../trace/store.js";
import { waitSpanId } from "../trace/runtime.js";
import {
  flushTrace, history, missingTrace, outboxEvents, runProgress, stageTrace, updateProgress, type TraceOutbox,
} from "./progress.js";

type Trigger = "external_inputs" | "dependencies" | "resources" | "verifier_environment" | "approval" | "observation";
export interface SessionSignal {
  factoryId: string;
  runId: string;
  receiptDigest: string;
  eventId: string;
  trigger: Trigger;
  nodeId?: string;
}

export interface ApprovalBinding {
  factoryId: string;
  projectId?: string;
  runId: string;
  receiptDigest: string;
  reason: string;
  scope?: string;
  nodeId?: string;
  approvalId?: string;
}

export interface NodeQuery {
  verifiedTarget?: { baseSha: string; headSha: string; changeDigest: string; unitId?: string; subjectDigest: string };
  factoryId: string;
  projectId?: string;
  runId: string;
  receiptDigest: string;
  node: Extract<ExecutionNode, { kind: "pipeline" | "delivery" }>;
  eventId: string;
  revision: number;
}

export interface SignalHost {
  readApproval?: (request: ApprovalBinding & Partial<AuthorizationRequest>) => Promise<HostApproval | (ApprovalBinding & {
    decision: "approved"; expiresAt: string; evidenceRef: string; source?: "host" | "human";
  }) | undefined>;
  queryNode?: (request: NodeQuery) => Promise<NodeObservation | undefined>;
}

export interface SignalResult {
  outcome: "resumed" | "waiting" | "advanced" | "duplicate" | "superseded";
  status: RunStatus;
  nodeId?: string;
  evidenceRef?: string;
}
interface Entry extends TraceOutbox { signal: SessionSignal; result?: SignalResult }
const opaque = (s: unknown) => typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(s);

function inbox(dir: string): Entry[] {
  const file = path.join(dir, "signals.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
}

function pendingEvents(dir: string, journal?: readonly TraceEvent[]) {
  const progress = history(dir);
  const signals = inbox(dir)[0];
  if (!progress.traceOutbox && !signals?.traceOutbox) return [];
  const state = loadRunState(dir);
  const events = [
    ...outboxEvents(progress, state),
    ...(signals ? outboxEvents(signals, state) : []),
  ];
  return missingTrace(events, journal ?? readTrace(dir).events);
}

export function pendingBusinessTrace(
  dir: string, journal?: readonly TraceEvent[], queued?: { overlap: number }
): number {
  if (queued) queued.overlap = 0;
  try {
    const events = pendingEvents(dir, journal);
    if (queued && events.length) {
      const keys = pendingKeys(dir);
      queued.overlap = events.filter(e => keys.has(digest([e.source, e.sourceEventId]))).length;
    }
    return events.length;
  }
  catch { return 1; } // An unreadable outbox cannot establish complete coverage.
}

export function recoverBusinessTrace(dir: string): void {
  for (const event of pendingEvents(dir)) {
    if (!appendTrace(dir, event)) throw new Error("Business trace recovery incomplete");
  }
}

export function pendingSignals(dir: string) {
  return inbox(dir).filter(row => !row.result).map(row => row.signal);
}

function validateSignal(signal: SessionSignal) {
  if (!opaque(signal.eventId) || !opaque(signal.factoryId) || typeof signal.receiptDigest !== "string" ||
      !/^[a-f0-9]{64}$/.test(signal.receiptDigest) ||
      !["external_inputs", "dependencies", "resources", "verifier_environment", "approval", "observation"].includes(signal.trigger) ||
      (signal.trigger === "observation" ? !opaque(signal.nodeId) : signal.nodeId !== undefined) ||
      Object.keys(signal).some(k => !["factoryId", "runId", "receiptDigest", "eventId", "trigger", "nodeId"].includes(k))) {
    throw new Error("Invalid session signal");
  }
}

async function advanceNodes(dir: string, config: FactoryConfig, signal: SessionSignal, receipt: RunReceipt,
  query: SignalHost["queryNode"], signalSpanId: string, context?: TargetContext): Promise<SignalResult> {
  const state = loadRunState(dir);
  const { runId, receiptDigest, factoryId } = signal;
  const nodes = receipt.executionNodes ?? [];
  const target = nodes.find(n => n.id === signal.nodeId);
  if (!target || (target.kind !== "pipeline" && target.kind !== "delivery")) throw new Error("Invalid signal node");
  const chain = target.kind === "delivery" ? [target] : nodes.filter(n => n.kind === "pipeline");
  let priorRevision = 0;
  let refresh = !!receipt.targetProof;
  for (const node of chain) {
    const progress = runProgress(dir, state, receipt);
    const visual = progress.visualAcceptance;
    if (finalVisualNode(node) && visual?.required && !visual.cleared) {
      return { outcome: "waiting", status: state.status, nodeId: "visual-acceptance" };
    }
    const rows = progress.observations.filter(o => o.event.receiptDigest === receiptDigest);
    const prior = rows.findLast(o => o.event.nodeId === node.id &&
      (!finalVisualNode(node) || !visual?.required || o.visualDigest === visual.evidenceDigest));
    // A newer upstream observation invalidates all older descendants.
    refresh ||= node.id === target.id || prior?.confirmation?.status !== "confirmed" || prior.event.revision <= priorRevision;
    if (!refresh && prior) { priorRevision = prior.event.revision; continue; }
    const held = { outcome: "waiting", status: state.status, nodeId: node.id } as const;
    if (!query) return held;
    const revision = rows.reduce((max, o) => Math.max(max, o.event.revision), 0) + 1;
    const eventId = digest([signal.eventId, node.id, receiptDigest]);
    const recorded = rows.find(o => o.event.eventId === eventId);
    if (!recorded) {
      const startedAt = new Date().toISOString();
      const observed = await query({ runId, factoryId, projectId: state.projectId, receiptDigest,
        ...(receipt.targetProof && receipt.revision?.changeDigest && { verifiedTarget: {
          baseSha: receipt.revision.baseSha, headSha: receipt.revision.headSha, changeDigest: receipt.revision.changeDigest,
          unitId: receipt.revision.unitId, subjectDigest: receipt.targetProof.subjectDigest,
        } }),
        node: structuredClone(node), revision, eventId });
      if (!observed) return held;
      if (observed.nodeId !== node.id || observed.eventId !== eventId || observed.revision !== revision ||
          observed.runId !== runId || observed.receiptDigest !== receiptDigest) throw new Error("Invalid adapter binding");
      if (prior && prior.event.revision > priorRevision &&
          isDeepStrictEqual(prior.event, { ...observed, revision: prior.event.revision, eventId: prior.event.eventId })) {
        if (prior.confirmation?.status !== "confirmed" ||
            (node.kind === "pipeline" && node.live && prior.event.status !== "live")) return held;
        priorRevision = prior.event.revision;
        continue;
      }
      await updateProgress(dir, config, { observation: observed, startedAt, signalSpanId }, context);
    }
    const latest = runProgress(dir, state, receipt).observations.findLast(o => o.event.nodeId === node.id);
    if (latest?.event.eventId !== eventId || latest.confirmation?.status !== "confirmed" ||
        (node.kind === "pipeline" && node.live && latest.event.status !== "live")) return held;
    priorRevision = latest.event.revision;
  }
  return { outcome: "advanced", status: state.status };
}

// Accept signals only from a trusted local host. Payloads never carry decisions or commands.
export async function dispatchSignal(dir: string, config: FactoryConfig, signal: SessionSignal, host: SignalHost,
  resume: (opts: ResumeSessionOptions) => Promise<StartSessionResult>, context?: TargetContext): Promise<SignalResult> {
  validateSignal(signal);
  const { eventId, factoryId, runId, receiptDigest, trigger } = signal;
  const release = claim(path.join(dir, "signals.lock"));
  const spanId = "signal:" + digest(eventId).slice(0, 24);
  let processing = false;
  try {
    const state = loadRunState(dir);
    if (state.runId !== runId || state.factoryId !== factoryId) throw new Error("Wrong signal scope");
    const rows = inbox(dir);
    if (rows[0]) flushTrace(dir, rows[0], state);
    if (trigger === "observation") flushTrace(dir, history(dir), state);
    const prior = rows.find(r => r.signal.eventId === eventId);
    if (prior && !isDeepStrictEqual(prior.signal, signal)) throw new Error("Conflicting signal");
    if (prior?.result) return { outcome: "duplicate", status: state.status };
    const receipt: RunReceipt = JSON.parse(fs.readFileSync(path.join(dir, "receipt.json"), "utf8"));
    // Keep the shared signal outbox on the first entry for v0.5 array compatibility.
    const persist = (input: TraceInput) => {
      freezeLegacyBeforeMutation(dir);
      stageTrace(rows[0]!, state, [input]);
      writeJsonAtomic(path.join(dir, "signals.json"), rows);
      flushTrace(dir, rows[0]!, state, true);
    };
    const entry: Entry = prior ?? { signal };
    const finish = (result: SignalResult, invalidProof = false) => {
      entry.result = result;
      processing = false;
      persist({
        kind: "signal", type: invalidProof ? "signal.rejected" : "signal." + result.outcome, spanId,
        status: invalidProof ? "rejected" : result.outcome === "superseded" ? "stale" :
          result.outcome === "waiting" ? "blocked" : "passed",
        source: "signals", sourceEventId: spanId + ":result", nodeId: signal.nodeId ?? result.nodeId,
        reason: invalidProof ? "invalid_approval" : trigger, inputDigest: receiptDigest,
        evidenceRefs: result.evidenceRef ? [result.evidenceRef] : undefined,
      });
      return result;
    };
    if (receipt.runId !== runId || receipt.factoryId !== factoryId || digest(receipt) !== receiptDigest ||
        receipt.status !== state.status) {
      if (prior) return finish({ outcome: "superseded", status: state.status });
      throw new Error("Stale signal receipt");
    }
    if (trigger === "observation") {
      if (state.status !== "passed") throw new Error("Local verification not complete");
      await assertDeliveryTarget(dir, state, receipt, context);
      if (!receipt.executionNodes?.some(n => n.id === signal.nodeId && (n.kind === "pipeline" || n.kind === "delivery"))) {
        throw new Error("Invalid signal node");
      }
    } else if (trigger === "approval" ? !matchesWaitingReceipt(state, receipt) || !state.wait ||
        state.wait.reason === "dry_run_plan_only" : state.status !== "waiting_inputs" || state.wait?.reason !== trigger) {
      throw new Error("Signal does not match current wait");
    }
    if (!prior) {
      rows.push(entry);
      persist({
        kind: "signal", type: "signal.received", spanId, status: "running", source: "signals",
        sourceEventId: spanId + ":received", reason: trigger, inputDigest: receiptDigest,
        nodeId: signal.nodeId, parentSpanId: state.wait ? waitSpanId(state.wait) : "run",
      });
    }
    processing = true;
    if (trigger === "observation") return finish(await advanceNodes(dir, config, signal, receipt, host.queryNode, spanId, context));
    const opts: ResumeSessionOptions = { factoryId, expectedReceiptDigest: receiptDigest };
    let evidenceRef: string | undefined;
    if (trigger === "approval" && strictApproval(state, config)) {
      const approvalId = state.wait!.approvalId;
      if (!approvalId) throw new Error("Missing approval id");
      const proof = await captureAuthorization(dir, { factoryId, receiptDigest, approvalId }, {
        readApproval: async request => {
          const result = await host.readApproval?.(request);
          if (result && (!("actorRef" in result) || result.decision !== "approved")) throw new Error("Invalid approval binding");
          return result;
        },
      });
      if (!proof) return finish({ outcome: "waiting", status: state.status });
      if (proof.decision !== "approved") throw new Error("Conflicting approval binding");
      Object.assign(opts, { approve: true, approvalId, grantRef: proof.grantRef });
      evidenceRef = proof.evidenceRef;
    } else if (trigger === "approval") {
      const { reason, nodeId, approvalId } = state.wait!;
      const request: ApprovalBinding = { factoryId, runId, receiptDigest, projectId: state.projectId, reason, nodeId, approvalId };
      const scope = approvalScope(state.wait!);
      const proof = await host.readApproval?.({ ...request, scope });
      if (!proof) return finish({ outcome: "waiting", status: state.status });
      if (proof.decision !== "approved" || !opaque(proof.evidenceRef) ||
          !scope || (proof.scope !== undefined && proof.scope !== scope) ||
          (proof.source !== undefined && proof.source !== "host" && proof.source !== "human") ||
          !Object.keys(request).every(k => proof[k as keyof ApprovalBinding] === request[k as keyof ApprovalBinding]) ||
          !validDecisionExpiry(proof.expiresAt)) {
        finish({ outcome: "waiting", status: state.status }, true);
        throw new Error("Invalid approval binding");
      }
      Object.assign(opts, { approve: true, approvalId, approvalExpiresAt: proof.expiresAt, approvalEvidenceRef: proof.evidenceRef });
      evidenceRef = proof.evidenceRef;
    }
    try {
      const result = await resume(opts);
      return finish({ outcome: "resumed", status: result.status, evidenceRef });
    } catch (error) {
      if (error instanceof StillWaiting) return finish({ outcome: "waiting", status: state.status });
      throw error;
    }
  } catch (error) {
    // Keep the inbox pending. A caller must reconcile any external effect before retry.
    if (processing) appendTrace(dir, {
      kind: "signal", type: "signal.unresolved", status: "unknown", source: "signals",
      spanId, sourceEventId: spanId + ":unresolved", reason: trigger, inputDigest: receiptDigest,
    });
    throw error;
  } finally {
    release();
  }
}
