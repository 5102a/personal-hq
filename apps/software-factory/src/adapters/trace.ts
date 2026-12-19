import { createHash, randomUUID } from "node:crypto";
import { reviewCommand } from "../exec/review.js";
import { readOnlyCommand } from "../exec/read-only.js";
import { cliUsage } from "./cli-usage.js";
import { isAgyPermissionDeniedError } from "./agy-contract.js";
import { ReviewEvidenceError, InvalidReviewDecision, invalidReviewDiagnostic } from "./review.js";
import { execSilent, type SilentExecOptions, type SilentExecResult } from "../exec/silent-exec.js";
import type { TraceInput, TraceStatus } from "../trace/model.js";
import { appendTrace } from "../trace/store.js";
import { applyFileOperations, type ApplyOperationsOptions } from "../workspace/patch-applier.js";
import type { AdapterRuntimeContext, BuildRequest } from "./types.js";

interface Failure {
  retrySafe: boolean;
  reason: string;
  evidenceRefs: string[];
}

// Keep the original diagnostic for existing callers, never infer safety from its text.
class AdapterFailure extends Error {
  constructor(error: unknown, readonly detail: Failure) {
    super(error instanceof Error ? error.message : String(error), { cause: error });
  }
}

export function adapterFailure(error: unknown): Failure | undefined {
  if (error instanceof ReviewEvidenceError) {
    return { retrySafe: false, reason: "review_evidence_invalid", evidenceRefs: error.proofDigest ? ["proof:" + error.proofDigest] : [] };
  }
  if (error instanceof InvalidReviewDecision) {
    return { retrySafe: false, reason: "review_invalid_decision", evidenceRefs: [] };
  }
  return error instanceof AdapterFailure ? error.detail : undefined;
}

/** A local preflight error, before any tool/host dispatch. */
export function beforeDispatchFailure(error: unknown): Error {
  return new AdapterFailure(error, { retrySafe: true, reason: "provider_unavailable", evidenceRefs: [] });
}

function digest(text: string): string {
  return "sha256:" + createHash("sha256").update(text).digest("hex");
}

interface ToolContext {
  runtime: AdapterRuntimeContext;
  providerId: string;
  stage: "plan" | "build" | "verify";
  role?: string;
  model?: string;
  codex?: boolean;
}

type Metrics = Pick<TraceInput, "tokensIn" | "tokensOut" | "costUsd">;

/** One actual transport, local process or operation. Never record CLI arguments or stream text. */
export class ToolCall {
  private readonly spanId = "tool:" + randomUUID();
  private readonly started = Date.now();
  private ordinal = 0;
  private lastHeartbeat = 0;
  private waitingSince?: number;
  private waited?: number;
  private taskId?: string;
  private state?: string;
  private metrics?: Metrics & Pick<TraceInput, "processExited" | "peakProcesses">;

  constructor(
    private readonly context: ToolContext,
    private readonly tool: string,
    input: string,
    previousSpanId?: string
  ) {
    this.emit("tool.started", "running", { inputDigest: digest(input), previousSpanId });
  }

  private emit(type: string, status: TraceStatus, fields: Partial<TraceInput> = {}): void {
    const { runtime, stage, providerId, role, model } = this.context;
    appendTrace(runtime.runDir, {
      kind: "tool", type, status, stage, providerId, role, model, tool: this.tool,
      source: "adapter", sourceEventId: this.spanId + ":" + ++this.ordinal,
      spanId: this.spanId, parentSpanId: runtime.traceSpanId,
      attempt: runtime.traceAttempt, nodeId: runtime.traceNodeId,
      taskId: this.taskId, ...fields,
    });
  }

  // Only host-reported task IDs are correlatable. Treat even opaque labels as untrusted.
  observe(taskId?: string, state?: string, timestamp?: string): void {
    const occurredAt = typeof timestamp === "string" && /^\d{4}-\d{2}-\d{2}T/.test(timestamp) && Number.isFinite(Date.parse(timestamp))
      ? new Date(timestamp).toISOString() : undefined;
    const received = !this.taskId && typeof taskId === "string" && taskId.length > 0;
    if (received) this.taskId = "task:" + digest(taskId).slice(7);
    const now = Date.now();
    const changed = state && this.state !== state;
    if (changed && this.waitingSince !== undefined) {
      this.waited = (this.waited ?? 0) + Math.max(0, now - this.waitingSince);
      this.waitingSince = undefined;
    }
    if (state) this.state = state;
    if (received) this.emit("tool.received", "running", { occurredAt });
    if (changed && (state === "submitted" || state === "input-required")) {
      this.waitingSince = now;
      this.emit("tool.waiting", "waiting", { reason: state, occurredAt });
    } else if (changed && state === "working") {
      this.emit("tool.working", "running", { waitingMs: this.waited, occurredAt });
    } else if (!received && !changed && now - this.lastHeartbeat >= 5000) {
      this.emit("tool.heartbeat", this.waitingSince !== undefined ? "waiting" : "running", { occurredAt });
    } else {
      return;
    }
    this.lastHeartbeat = now;
  }

  private timing() {
    const now = Date.now();
    const waitingMs = this.waitingSince === undefined ? this.waited
      : (this.waited ?? 0) + Math.max(0, now - this.waitingSince);
    return { durationMs: Math.max(0, now - this.started - (waitingMs ?? 0)), waitingMs };
  }

  unsupported(): string {
    this.emit("tool.rejected", "rejected", { reason: "method_unsupported", ...this.timing() });
    return this.spanId;
  }

  recordProcess(result: SilentExecResult) {
    this.metrics = {
      ...cliUsage(result.stdout, this.context.codex),
      processExited: result.processExited, peakProcesses: result.peakProcesses,
    };
  }

  processFailure(error: unknown, result: SilentExecResult) {
    // A child can emit any message or exit code. Only a failed spawn proves no dispatch.
    if (result.spawnFailed) return this.fail(error, "provider_unavailable", true);
    if (result.stoppedBy === "cancelled") return this.fail(error, "provider_cancelled");
    if (result.stoppedBy) return this.fail(error, result.stoppedBy);
    if (result.timedOut || result.exitCode === 124) return this.fail(error, "provider_timeout");
    if ([137, 143].includes(result.exitCode)) return this.fail(error, "provider_interrupted");
    const diagnostic = error instanceof Error ? error.message : result.stderr;
    if (this.context.runtime.reviewIsolation && (/permission denied or provider rejected/.test(diagnostic) || isAgyPermissionDeniedError(error))) {
      this.context.runtime.reviewIsolation.denied = "provider_denied";
      return this.fail(new ReviewEvidenceError("provider_denied"), "review_evidence_invalid");
    }
    if (this.context.stage === "verify" && (error instanceof InvalidReviewDecision || invalidReviewDiagnostic(diagnostic))) {
      return this.fail(new InvalidReviewDecision(), "review_invalid_decision");
    }
    const rejected = isAgyPermissionDeniedError(error) ||
      /Read-only CLI contract failed \((?:provider status|provider rejected|permission denied|invalid decision)|review_rejected\./.test(diagnostic);
    return this.fail(error, rejected ? "provider_rejected" : "provider_failed");
  }

  done(text: string, metrics?: Metrics): void {
    this.emit("tool.completed", "passed", {
      outputDigest: digest(text), bytes: Buffer.byteLength(text),
      ...this.timing(), ...this.metrics, ...metrics,
    });
  }

  fail(error: unknown, reason?: string, retrySafe = false): Error {
    reason ??= error instanceof InvalidReviewDecision ? "review_invalid_decision"
      : error instanceof Error && error.name === "TimeoutError" ? "provider_timeout"
      : error instanceof Error && error.name === "AbortError" ? "provider_cancelled" : "provider_unconfirmed";
    const status = reason === "provider_cancelled" ? "cancelled"
      : reason === "provider_rejected" ? "rejected"
      : reason === "provider_unconfirmed" || reason === "provider_timeout" ? "unknown" : "failed";
    this.emit("tool." + status, status, { reason, ...this.timing(), ...this.metrics });
    return new AdapterFailure(error, { reason, retrySafe, evidenceRefs: [this.spanId] });
  }
}

export async function tracedExec(
  context: ToolContext, tool: "cli-agent" | "local-cli", prompt: string, options: SilentExecOptions
) {
  const call = new ToolCall(context, tool, prompt);
  const observe = (forward?: (text: string) => void) => (text: string) => {
    if (text) call.observe();
    forward?.(text);
  };
  try {
    const { readOnlyScratch, reviewIsolation } = context.runtime;
    if (reviewIsolation && options.stdin !== prompt && !options.args?.some(arg => arg.includes(prompt))) {
      throw new ReviewEvidenceError("missing_packet");
    }
    const command = reviewIsolation ? reviewCommand(options, readOnlyScratch!)
      : readOnlyScratch ? readOnlyCommand(options, readOnlyScratch) : options;
    const result = await execSilent({
      ...command,
      killProcessGroup: true, signal: context.runtime.signal, onStdout: observe(options.onStdout), onStderr: observe(options.onStderr),
    });
    call.recordProcess(result);
    if (reviewIsolation) {
      reviewIsolation.dispatched = !result.spawnFailed;
      if (/(?:operation not permitted|permission denied|\bEACCES\b|\bEPERM\b|sandbox-exec:|bwrap:)/i.test(result.stderr)) {
        reviewIsolation.denied = "read_denied";
      }
      if (result.exitCode === 0 && !result.stoppedBy && !result.timedOut &&
          digest(prompt) === "sha256:" + reviewIsolation.promptDigest) reviewIsolation.confirmed = "sandbox";
    }
    return { result, call };
  } catch (error) {
    if (error instanceof ReviewEvidenceError) {
      call.fail(error, "review_evidence_invalid");
      throw error;
    }
    throw call.fail(error);
  }
}

export function tracedPatch(req: BuildRequest, options: ApplyOperationsOptions, preflight?: () => void): string[] {
  if (!options.operations.length) return applyFileOperations(options);
  const call = new ToolCall({
    runtime: req.runtime, providerId: req.providerId, stage: "build", role: req.role?.roleName,
  }, "workspace.patch", JSON.stringify(options.operations));
  try {
    preflight?.();
    const applied = applyFileOperations(options);
    call.done(JSON.stringify(applied));
    return applied;
  } catch (error) {
    // The applier writes sequentially. Even a scope error may follow successful writes.
    throw call.fail(error, "patch_unconfirmed");
  }
}
