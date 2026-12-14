import { randomUUID } from "node:crypto";
import type { SoftwareFactoryKernel } from "./kernel.js";
import type { FactoryEvent, SessionSummary } from "../types.js";
import type { SignalResult } from "../state/signals.js";

export interface ReadySessionResult {
  runId: string;
  result?: SignalResult;
  error?: string;
}

/** Foreground only. Untrusted events can request a check, never an approval. */
export function watchReadySessions(
  kernel: SoftwareFactoryKernel, factoryId: string, notify: (result: ReadySessionResult) => void
) {
  if (!factoryId || !kernel.factories.get(factoryId).valid) throw new Error("Choose a valid factory");
  let stopped = false;
  const queue = new Map<string, Promise<void>>();
  function schedule(row: SessionSummary) {
    const runId = row.sessionId;
    const task = (queue.get(runId) ?? Promise.resolve()).then(async () => {
      if (stopped) return;
      let outcome: ReadySessionResult;
      try {
        const { state, progress } = await kernel.sessions.get(runId, factoryId);
        const trigger = state.wait?.reason;
        if (stopped || state.status !== "waiting_inputs" || !progress?.receiptDigest ||
            !(trigger === "dependencies" || trigger === "resources" || trigger === "external_inputs" ||
              trigger === "verifier_environment")) return;
        const result = await kernel.sessions.signal({
          factoryId, runId, trigger, eventId: randomUUID(), receiptDigest: progress.receiptDigest,
        });
        outcome = { runId, result };
      } catch (error) {
        outcome = { runId, error: error instanceof Error ? error.message : "Unable to resume" };
      }
      try { notify(outcome); } catch { /* An observer cannot stop other waiting sessions. */ }
    }).finally(() => { if (queue.get(runId) === task) queue.delete(runId); });
    queue.set(runId, task);
  }
  function scan(event?: FactoryEvent) {
    if (stopped) return;
    const rows = kernel.sessions.list({ factoryId });
    const upstream = event?.sessionId ? rows.find(s => s.sessionId === event.sessionId) : undefined;
    for (const row of rows) {
      if (row.status !== "waiting_inputs" || row.factoryId !== factoryId || !row.wait) continue;
      if (event) {
        if (event.type === "project.upserted") {
          if (row.wait.reason !== "external_inputs" || row.projectId !== event.payload.projectId) continue;
        } else if (row.wait.reason === "dependencies") {
          if (upstream?.status !== "passed" || upstream.projectId !== row.projectId ||
              upstream.requirementId !== row.requirementId ||
              !row.wait.gaps.some(g => g.inputs.includes(upstream.specId))) continue;
        } else if (row.wait.reason !== "resources") continue;
      }
      schedule(row);
    }
  }
  const stop = kernel.eventBus.subscribe({
    factoryId, types: ["session.completed", "session.failed", "session.cancelled", "project.upserted"],
  }, scan);
  scan();
  return {
    async idle() {
      while (queue.size) await Promise.all([...queue.values()]);
    },
    stop() { stopped = true; stop(); },
  };
}
