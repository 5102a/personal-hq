import { createHash, randomUUID } from "node:crypto";
import type { BuildOutcome } from "../types.js";
import type { BuildRequest, HarnessAdapter } from "./types.js";
import { adapterFailure } from "./trace.js";

export interface ClaudeTurn {
  id: string;
  resume: boolean;
}

function binding(req: BuildRequest): string {
  const { runId, runDir, worktreePath } = req.runtime;
  return createHash("sha256").update(JSON.stringify([
    runId, runDir, worktreePath, req.providerId, req.execution?.model, req.role, req.specView,
  ])).digest("hex");
}

export interface RestoredClaudeTurn {
  id: string;
  bindingDigest: string;
  nextRound: number;
}

// Recovery supplies the exact verified transcript identity. Never use --continue.
export function claudeSessionHarness(
  invoke: (request: BuildRequest, turn: ClaudeTurn) => Promise<BuildOutcome>,
  restored?: RestoredClaudeTurn
): HarnessAdapter {
  const id = restored?.id ?? randomUUID();
  const sessionDigest = createHash("sha256").update(id).digest("hex");
  let owner = restored?.bindingDigest;
  let expectedRound: number | undefined = restored?.nextRound ?? 1;
  async function send(req: BuildRequest, resume: boolean) {
    req.runtime.signal?.throwIfAborted();
    const current = binding(req);
    if (expectedRound === undefined || req.round !== expectedRound ||
        (resume ? owner !== current || !req.repairFeedback?.trim() : owner !== undefined)) {
      throw new Error("No matching live native session for this turn");
    }
    owner = current;
    expectedRound = undefined; // Consume before awaiting; ambiguous exits cannot be replayed.
    const notify = req.runtime.onNativeStatus;
    notify?.({ state: "submitted", sessionDigest });
    try {
      const result = await invoke(req, { id, resume });
      notify?.({ state: "completed", sessionDigest, bindingDigest: current });
      if (!result.needsInput) expectedRound = req.round + 1;
      return result;
    } catch (error) {
      notify?.({ state: adapterFailure(error)?.retrySafe ? "failed" : "unconfirmed", sessionDigest });
      throw error;
    }
  }
  return {
    capabilities: () => ({ submitGoal: !restored, resume: true, feedback: true, cancel: false, events: false }),
    submitGoal: req => send(req, false),
    feedback: req => send(req, true),
  };
}

export function readClaudeTurn(stdout: string, expectedId: string): string {
  let value;
  try { value = JSON.parse(stdout); } catch { throw new Error("Invalid Claude session response"); }
  if (value?.type !== "result" || value.session_id !== expectedId || value.subtype !== "success" ||
      value.is_error !== false || typeof value.result !== "string" || !value.result.trim()) {
    throw new Error("Missing, failed or mismatched Claude session result");
  }
  return value.result.trim().replaceAll(expectedId, "[session]");
}
