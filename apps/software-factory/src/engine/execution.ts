import { digest } from "../state/actions.js";
import type { CheckResult, ExecutionSelection, RunState, WorkOrder } from "../types.js";

export function selectExecution(spec: WorkOrder, revision: boolean): ExecutionSelection {
  const requested = spec.execution?.mode ?? "managed";
  if (revision && requested === "native") return { requested, effective: "managed", reason: "revision_verification" };
  // Capability alone does not authorize skipping a managed planning stage.
  if (requested === "native") return { requested, effective: "native", reason: "explicit_native" };
  if (requested === "auto") return { requested, effective: "managed", reason: "auto_conservative" };
  return { requested, effective: "managed", reason: spec.execution ? "explicit_managed" : "default_managed" };
}

export function matchesExecution(state: RunState, spec: WorkOrder): boolean {
  if (!state.execution) return !spec.execution;
  const expected = selectExecution(spec, !!state.revision);
  return digest(state.execution) === digest(expected);
}

export function needsNativeReconciliation(state: RunState): boolean {
  const status = state.nativeAttempt?.state;
  return status === "submitted" || status === "unconfirmed" || status === "cancel_requested";
}

// A continuation may see public check symptoms, never the hidden suite's name,
// output, or independent review packet.
export function nativeFeedback(checks: CheckResult[], reviewRejected: boolean): string {
  if (reviewRejected) return "Independent review rejected the change. Recheck the original requirements and correct the implementation.";
  const failures = checks.filter(check => !check.passed);
  const publicErrors = failures.filter(check => check.layer === "deterministic")
    .map(check => check.name + ": " + check.sanitizedSymptom);
  if (failures.some(check => check.layer === "holdout")) {
    publicErrors.push("Private verification failed. Recheck edge cases against the original requirements.");
  }
  return publicErrors.join("\n").slice(0, 4000);
}
