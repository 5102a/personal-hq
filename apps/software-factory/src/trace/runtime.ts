import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  currentProcessInstanceId,
  isProcessInstanceAlive,
  isProcessInstanceToken,
} from "../runtime/process-instance.js";
import { digest } from "../state/actions.js";
import type { RunReceipt, RunWait } from "../types.js";
import type { TraceInput, TraceStatus } from "./model.js";
import { appendTrace } from "./store.js";

// A new run directory or resume.lock serializes acquisition. A stale marker can
// only be replaced after the resumable state and its receipt have been validated.
// Never use process death as permission to repeat an interrupted dispatch.
export function claimTraceOwner(runDir: string) {
  const file = path.join(runDir, "trace-owner.json");
  const nonce = randomUUID();
  const instanceId = currentProcessInstanceId();
  const owner = JSON.stringify({ pid: process.pid, nonce, ...(instanceId ? { instanceId } : {}) });
  const prior = fs.lstatSync(file, { throwIfNoEntry: false });
  if (prior) {
    if (!prior.isFile() || prior.nlink !== 1) throw new Error("Invalid execution owner");
    const text = fs.readFileSync(file, "utf8");
    const existing = JSON.parse(text);
    if (!Number.isSafeInteger(existing.pid) || existing.pid <= 0 || !existing.nonce) {
      throw new Error("Invalid execution owner");
    }
    if (existing.instanceId !== undefined && !isProcessInstanceToken(existing.instanceId)) {
      throw new Error("Invalid execution owner");
    }
    try {
      process.kill(existing.pid, 0);
      // On Windows a PID can be reused immediately after the original process
      // exits. Its process-instance pipe proves whether that instance survives.
      if (!existing.instanceId || isProcessInstanceAlive(existing.instanceId) !== false) {
        throw new Error("Run is still held by an active execution");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    if (fs.readFileSync(file, "utf8") !== text) throw new Error("Execution owner changed");
    fs.unlinkSync(file);
  }
  const pending = file + "." + nonce;
  try {
    fs.writeFileSync(pending, owner, { flag: "wx", flush: true, mode: 0o600 });
    fs.linkSync(pending, file);
  } finally {
    if (fs.existsSync(pending)) fs.unlinkSync(pending);
  }
  return () => {
    try {
      if (fs.lstatSync(file).isFile() && fs.readFileSync(file, "utf8") === owner) fs.unlinkSync(file);
    } catch {
      // Cleanup must not change a completed receipt or trigger another dispatch.
    }
  };
}

// Only engine-owned IDs and fixed reason codes enter the journal. A receipt or an
// attempt can be looked up by its digest without exposing logs, diffs or prompts.
export function emitEngine(runDir: string, event: TraceInput) {
  appendTrace(runDir, {
    source: "engine", sourceEventId: event.spanId + ":" + event.type,
    ...event,
  });
}

export function waitSpanId(wait: RunWait) {
  return "wait:" + digest([wait.since, wait.reason, wait.nodeId, wait.approvalId]).slice(0, 24);
}

export function closeTraceWait(
  runDir: string, wait: RunWait, status: "passed" | "cancelled" | "rejected", waitingMs: number
) {
  emitEngine(runDir, {
    kind: "wait", type: "wait." + status, spanId: waitSpanId(wait), parentSpanId: "run",
    status, reason: wait.reason, nodeId: wait.nodeId, waitingMs,
  });
}

export function traceReceipt(runDir: string, receipt: RunReceipt, override?: "rejected", links?: string[], failureReason?: string) {
  const status = override ?? (receipt.status === "blocked_red_gate" ? "blocked"
    : receipt.status === "paused_for_approval" || receipt.status === "waiting_inputs" ? "waiting"
    : receipt.status === "passed" || receipt.status === "cancelled" ? receipt.status : "failed");
  const hash = digest(receipt);
  const spanId = "receipt:" + hash.slice(0, 24);
  emitEngine(runDir, {
    kind: "artifact", type: "receipt.written", status: "passed", spanId, parentSpanId: "run",
    occurredAt: receipt.finishedAt, outputDigest: hash, links, evidenceRefs: ["receipt:" + hash],
  });
  emitEngine(runDir, {
    kind: "run", type: "run." + status, spanId: "run", sourceEventId: "run:" + hash,
    status, reason: failureReason ?? receipt.wait?.reason ?? receipt.status,
    durationMs: receipt.executionMs, waitingMs: receipt.waitingMs,
    local: receipt.evidence?.local, evidenceRefs: ["receipt:" + hash],
  });
}

type Scope = Pick<TraceInput, "spanId" | "parentSpanId" | "nodeId" | "stage" | "links">;
type Route = { previousSpanId?: string; reason?: string; links?: string[] };

/** One synchronous scheduler per execution. A resume starts a fresh scheduler,
 * linked to the persisted wait; node IDs include the actual repair round. */
export class EngineTrace {
  private stage?: Scope;
  private stageStart = 0;
  private gate?: Scope;
  private gateWaitStart = 0;
  private gateStart?: number;
  private decision?: Scope;
  private last?: string;
  private failureReason?: string;

  constructor(readonly runDir: string, resumedFrom?: string) {
    this.last = resumedFrom;
  }

  emit(event: TraceInput) {
    emitEngine(this.runDir, event);
  }

  startStage(nodeId: string, stage: string, links: string[] = []) {
    const parents = new Set(links);
    if (this.last) parents.add(this.last);
    this.stage = { spanId: "stage:" + nodeId, parentSpanId: "run", nodeId, stage, links: [...parents] };
    this.stageStart = Date.now();
    this.emit({ ...this.stage, kind: "stage", type: "stage.started", status: "running" });
    return this.stage.spanId;
  }

  finishStage(status: TraceStatus, reason?: string, evidenceRefs?: string[]) {
    if (!this.stage) return;
    this.emit({ ...this.stage, kind: "stage", type: "stage." + status, status, reason,
      durationMs: Math.max(0, Date.now() - this.stageStart), evidenceRefs });
    this.last = this.stage.spanId;
    this.stage = undefined;
  }

  intakeDecision(status: TraceStatus, reason?: string, durationMs?: number, outputDigest?: string, costUsd?: number) {
    this.decision ??= {
      spanId: "decision:intake", parentSpanId: "stage:intake", stage: "intake", nodeId: "decision:intake",
    };
    this.emit({ ...this.decision, kind: "decision", type: "decision." + status,
      status, reason, durationMs, outputDigest, costUsd });
    if (status !== "running") this.decision = undefined;
  }

  wait(wait: RunWait, links: string[]) {
    const spanId = waitSpanId(wait);
    this.emit({ kind: "wait", type: "wait.started", status: "waiting", spanId, parentSpanId: "run",
      occurredAt: wait.since, reason: wait.reason, nodeId: wait.nodeId,
      links: this.last ? [...links, this.last] : links });
    this.last = spanId;
    return spanId;
  }

  waitForChecks(round: number, verification: string) {
    this.gate = { spanId: "gate:r" + round, parentSpanId: "run", stage: "gate", nodeId: "gate", links: [verification] };
    this.gateWaitStart = Date.now();
    this.gateStart = undefined;
    this.emit({ ...this.gate, kind: "gate", type: "gate.waiting", status: "waiting", reason: "verification" });
  }

  linkGate(links: string[]) {
    this.gate?.links?.push(...links);
  }

  gateStatus(status: TraceStatus, reason: string, evidenceRefs?: string[]) {
    if (!this.gate) return;
    const now = Date.now();
    if (status === "running") this.gateStart = now;
    this.emit({ ...this.gate, kind: "gate", type: "gate." + status, status, reason, evidenceRefs,
      waitingMs: Math.max(0, (this.gateStart ?? now) - this.gateWaitStart),
      durationMs: this.gateStart === undefined ? undefined : Math.max(0, now - this.gateStart) });
    if (status !== "running" && status !== "waiting") {
      this.last = this.gate.spanId;
      this.gate = undefined;
    }
  }

  abort(cancelled: boolean, reason: string) {
    this.failureReason = reason;
    const status = cancelled ? "cancelled" : "failed";
    if (this.decision) this.intakeDecision(status, reason);
    this.finishStage(status, reason);
    this.gateStatus(status, reason);
  }

  receipt(receipt: RunReceipt) {
    traceReceipt(this.runDir, receipt, undefined, this.last ? [this.last] : undefined, this.failureReason);
  }

  attempt(nodeId: string, role: string | undefined, attempt: number, providerId: string, model?: string, route?: Route) {
    const suffix = nodeId + ":" + attempt;
    const dispatch = { kind: "dispatch" as const, spanId: "dispatch:" + suffix,
      parentSpanId: this.stage?.spanId, stage: this.stage?.stage, nodeId, role, attempt };
    this.emit({ ...dispatch, type: "dispatch.queued", status: "queued" });
    const selected = { ...dispatch, providerId, model };
    this.emit({ ...selected, type: "dispatch.selected", status: "running", reason: route?.reason });
    const agent = { ...selected, kind: "agent" as const, spanId: "agent:" + suffix,
      parentSpanId: dispatch.spanId, ...route };
    let sentAt: number | undefined;
    return {
      context: { traceSpanId: agent.spanId, traceNodeId: nodeId, traceAttempt: attempt },
      send: () => {
        sentAt = Date.now();
        this.emit({ ...selected, type: "dispatch.sent", status: "passed" });
        this.emit({ ...agent, type: "agent.started", status: "running" });
        if (this.stage?.stage === "review" && this.gate) {
          this.linkGate([agent.spanId]);
          this.emit({ ...this.gate, kind: "gate", type: "gate.awaiting_review", status: "waiting",
            sourceEventId: this.gate.spanId + ":" + agent.spanId, reason: "review",
            waitingMs: Math.max(0, Date.now() - this.gateWaitStart) });
        }
      },
      finish: (status: TraceStatus, reason?: string, evidenceRefs?: string[], result?: { model?: string }) => {
        if (sentAt === undefined) {
          this.emit({ ...selected, type: "dispatch." + status, status, reason });
          return dispatch.spanId;
        }
        const outputDigest = result && digest(result);
        this.emit({ ...agent, type: "agent." + status, status, reason: reason ?? agent.reason,
          durationMs: Math.max(0, Date.now() - sentAt), model: result?.model ?? model, outputDigest,
          evidenceRefs: evidenceRefs ?? (outputDigest ? ["result:" + outputDigest] : undefined) });
        return agent.spanId;
      },
    };
  }

  route(previousSpanId: string, reason: string, retry: boolean, links: string[], evidenceRefs?: string[]): Route {
    const spanId = "decision:" + previousSpanId;
    this.emit({ kind: "decision", type: retry ? "dispatch.retry" : "dispatch.blocked",
      status: retry ? "confirmed" : "blocked", spanId, parentSpanId: this.stage?.spanId ?? "run",
      reason, links: [previousSpanId, ...links], evidenceRefs });
    return { previousSpanId, reason, links: [spanId] };
  }
}
