import fs from "node:fs";
import path from "node:path";
import { invalidReviewDiagnostic } from "../adapters/review.js";
import { getEventsFilePath, readSessionEvents } from "../kernel/event-bus.js";
import type { RunState } from "../types.js";
import type { TraceEvent, TraceKind, TraceStatus } from "./model.js";
import { safeTraceId } from "./model.js";

export function identifiers({ state, factoryId }: { state: RunState; factoryId: string }) {
  return {
    factoryId: safeTraceId(factoryId),
    ...(state.projectId !== undefined && { projectId: safeTraceId(state.projectId) }),
    ...(state.requirementId !== undefined && { requirementId: safeTraceId(state.requirementId) }),
    specId: safeTraceId(state.specId),
    ...(state.workflowVersion !== undefined && { workflowVersion: safeTraceId(state.workflowVersion) }),
    ...(state.pipelineId !== undefined && { pipelineId: safeTraceId(state.pipelineId) }),
    runId: safeTraceId(state.runId),
  };
}

// Earlier engines stored the terminal reason only in state.json. Never expose the raw error.
export function stopReason(state: RunState, root?: TraceEvent) {
  if (state.status !== "failed_error" || root?.status !== "failed") return undefined;
  if (root.reason === "provider_failed" && state.currentStage === "verify" && invalidReviewDiagnostic(state.error ?? "")) {
    return "review_invalid_decision";
  }
  if (root.reason && root.reason !== "failed_error" && root.reason !== "execution_error") return root.reason;
  const message = state.error ?? "";
  if (/^Exceeded maxTotalMinutes budget \([0-9.]+m\)$/.test(message)) return "budget_exceeded";
  if (message === "Work order deadline expired") return "deadline_exceeded";
  if (message === "Approval expired") return "approval_expired";
  if (/^Local CLI provider .+ timed out after [0-9.]+s$/.test(message)) return "provider_timeout";
  if (/Read-only CLI contract failed \(CLI execution exit (143|137)\)/.test(message)) return "provider_interrupted";
  if (/Read-only CLI contract failed \(provider status\)/.test(message)) return "provider_rejected";
  return undefined;
}

const milestones = new Map<string, [TraceKind, TraceStatus]>([
  ["session.created", ["run", "running"]], ["session.paused", ["run", "waiting"]],
  ["session.approved", ["approval", "confirmed"]], ["session.rejected", ["run", "rejected"]],
  ["session.completed", ["run", "passed"]], ["session.failed", ["run", "failed"]],
  ["session.cancelled", ["run", "cancelled"]], ["stage.changed", ["stage", "running"]],
  ["check.completed", ["check", "unknown"]], ["provider.invoked", ["agent", "unknown"]],
  ["review.completed", ["gate", "unknown"]], ["decision.completed", ["decision", "unknown"]],
]);

// Legacy seq is source metadata, not a durable cursor. Never replay payloads or infer causal edges.
export function legacyEvents(dir: string, state: RunState, traceId: string, snapshots = true): TraceEvent[] {
  const ts = Date.parse(state.startedAt) <= Date.now() ? new Date(state.startedAt).toISOString() : "";
  const { factoryId, ...ids } = identifiers({ state, factoryId: state.factoryId ?? "unknown" });
  const root: TraceEvent = {
    ...ids, ...(state.factoryId && { factoryId }), traceId, kind: "run", spanId: "run",
    type: "run.created", status: "unknown", source: "legacy", seq: 1, sourceEventId: "legacy:1",
    eventId: ids.runId + ":1", ts, occurredAt: ts,
  };
  const file = getEventsFilePath(dir);
  const stats = fs.lstatSync(file, { throwIfNoEntry: false });
  const rows: TraceEvent[] = [];
  if (state.factoryId && stats?.isFile() && stats.nlink === 1) {
    for (const event of readSessionEvents(dir)) {
      const rule = milestones.get(event.type);
      const p = event.payload;
      if (!rule || event.factoryId !== factoryId || event.sessionId !== state.runId ||
          !Number.isSafeInteger(event.seq) || typeof event.ts !== "string" || !(Date.parse(event.ts) <= Date.now()) ||
          (p?.projectId !== undefined && p.projectId !== state.projectId) ||
          (p?.specId !== undefined && p.specId !== state.specId) ||
          (p?.runId !== undefined && p.runId !== state.runId)) continue;
      const [kind, outcome] = rule;
      const status = kind === "check" && typeof p?.allPassed === "boolean"
        ? p.allPassed ? "passed" : "failed" : outcome;
      const seq = rows.length + 1;
      const ts = new Date(event.ts).toISOString();
      const row: TraceEvent = {
        ...root, seq, ts, occurredAt: ts, type: event.type, status, kind, eventId: root.runId + ":" + seq, sourceEventId: "legacy:" + seq,
        spanId: kind === "run" ? "run" : "legacy:" + seq,
      };
      if (kind === "run" && status === "passed") row.local = "passed";
      if (typeof p?.stage === "string" && ["intake", "plan", "build", "verify", "repair", "gate"].includes(p.stage)) {
        row.stage = p.stage;
      }
      if (kind === "agent" && typeof p?.providerId === "string") row.providerId = safeTraceId(p.providerId);
      rows.push(row);
    }
  }
  if (rows.length || !snapshots) return rows;
  if (!root.ts) return [];
  if (!(Date.parse(state.updatedAt) <= Date.now())) return [root];
  const updatedAt = new Date(state.updatedAt).toISOString();
  if (updatedAt < root.ts) return [root];
  const status: TraceStatus = state.status === "blocked_red_gate" ? "blocked" :
    state.status === "paused_for_approval" || state.status === "waiting_inputs" ? "waiting" :
    state.status === "passed" || state.status === "cancelled" ? state.status :
    state.status?.startsWith("failed_") ? "failed" : "unknown";
  return [root, {
    ...root, seq: 2, eventId: root.runId + ":2", sourceEventId: "legacy:2", ts: updatedAt, occurredAt: updatedAt,
    type: "run.snapshot", status, local: status === "passed" ? "passed" : "unknown",
  }];
}

// Snapshot fallback is authorized only before mutation, while the previous state is still on disk.
export function legacyPrefix(runDir: string, traceId: string, snapshots = false): TraceEvent[] {
  const state: RunState = JSON.parse(fs.readFileSync(path.join(runDir, "state.json"), "utf8"));
  if (state.runId !== path.basename(runDir)) return [];
  return legacyEvents(runDir, state, traceId, snapshots);
}
