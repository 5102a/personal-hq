import { targetProof } from "../delivery/target.js";
import { randomUUID } from "node:crypto";
import { initialVisual } from "../delivery/visual.js";
import fs from "node:fs";
import { needsNativeReconciliation } from "./execution.js";
import path from "node:path";
import type { RunReceipt, RunState, WorkOrder } from "../types.js";

const renamePause = new Int32Array(new SharedArrayBuffer(4));
const attemptsPerBurst = 16;
const retryDelaysMs = [2, 4, 8, 16, 32, 64];

// Windows readers can briefly deny replacement. Retry only the rename of the
// same file. Short bursts catch gaps between consecutive reads. Six bounded
// sleeps total 126 ms. Never remove the target.
export function replaceAtomicFile(tmpPath: string, filePath: string): void {
  const deadline = performance.now() + 350;
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (process.platform !== "win32" || performance.now() >= deadline ||
          (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") || !fs.existsSync(tmpPath)) {
        throw error;
      }
      if (attempt % attemptsPerBurst === 0) {
        const delay = retryDelaysMs[attempt / attemptsPerBurst - 1];
        if (delay === undefined || performance.now() + delay > deadline) throw error;
        Atomics.wait(renamePause, 0, 0, delay);
      }
    }
  }
}

export function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const content = JSON.stringify(data, null, 2) + "\n";
  const tmpPath = filePath + ".tmp." + randomUUID();
  const fd = fs.openSync(tmpPath, "wx");
  try {
    try {
      fs.writeFileSync(fd, content, "utf8");
    } finally {
      fs.closeSync(fd);
    }
    replaceAtomicFile(tmpPath, filePath);
  } catch (error) {
    try { fs.unlinkSync(tmpPath); } catch { /* Preserve the original failure, including a lost source. */ }
    throw error;
  }
}

export function saveRunState(runDir: string, state: RunState): void {
  state.updatedAt = new Date().toISOString();
  if (state.wait && state.status !== "paused_for_approval" && state.status !== "waiting_inputs") {
    state.waitingMs = (state.waitingMs ?? 0) + Math.max(0, Date.now() - Date.parse(state.wait.since));
    delete state.wait;
  }
  writeJsonAtomic(path.join(runDir, "state.json"), state);
}

export function loadRunState(runDir: string): RunState {
  const filePath = path.join(runDir, "state.json");
  if (!fs.existsSync(filePath)) {
    throw new Error(`Run state not found: ${filePath}`);
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as RunState;
}

export function computeNextAction(state: RunState, spec: WorkOrder): string {
  if (state.status === "waiting_inputs" && state.nativeCheckpoint && state.wait?.reason === "recovery") {
    return `Native checkpoint verified. Use sf resume ${state.runId} to continue the original task without resubmitting.`;
  }
  if (needsNativeReconciliation(state)) {
    return "Native task outcome unconfirmed. Reconcile the original provider task and worktree before retrying. Do not redispatch.";
  }
  if (state.nativeAttempt?.state === "cancel_confirmed") {
    return "The hub reports cancellation. Confirm worker exit and inspect the worktree before retrying.";
  }
  switch (state.status) {
    case "passed":
      if (state.revision) return "Read-only verification passed at " + state.revision.headSha + ". Delivery and live status are unknown.";
      if (!state.commitSha) return "Local verification passed. Inspect the uncommitted worktree. Delivery and live status are unknown.";
      return spec.governance?.autoMergeOnGreen && spec.metadata.riskLevel === "green"
        ? `All gates passed on branch '${state.worktreeBranch}' (${state.commitSha ?? "uncommitted"}). Ready for green-light merge.`
        : `All gates passed on branch '${state.worktreeBranch}' (${state.commitSha ?? "uncommitted"}). Inspect receipt & diff, then merge or open PR.`;
    case "paused_for_approval":
      if (state.wait?.reason === "dry_run_plan_only") {
        return `Plan preview only. To request execution use sf resume ${state.runId} --continue-plan${state.wait.approvalId ? " --approval-id " + state.wait.approvalId : ""}. A green order may start immediately. Yellow approval remains separate.`;
      }
      if (state.approvalProvenance === "strict") {
        return `Trusted approval required for ${state.wait?.reason}. Use sf resume ${state.runId} --approve --approval-id ${state.wait?.approvalId} --grant <ref>`;
      }
      return `Review ${state.wait?.nodeId ?? state.wait?.reason ?? "approval"} before ${state.currentStage}. Run sf resume ${state.runId} --approve${state.wait?.approvalId ? " --approval-id " + state.wait.approvalId : ""}`;
    case "waiting_inputs":
      if (state.wait?.reason === "builder_input") {
        return "Inspect the builder result, supply the missing decision and replan as a new run. Do not replay this workspace.";
      }
      if (state.wait?.reason === "recovery") return `Recovery confirmed. Inspect the prior execution before explicit sf resume ${state.runId}.`;
      return `Resolve ${state.wait?.reason}: ${state.wait?.gaps.map(g => g.owner + " (" + g.inputs.join(", ") + ")").join(", ")}. Run sf resume ${state.runId}`;
    case "blocked_red_gate":
      return `Blocked by red-gate governance policy (riskLevel=red). Explicit human execution/sign-off required.`;
    case "cancelled":
      return `Session cancelled by operator. Inspect runs/${state.runId}/state.json or start a new session.`;
    case "failed_scope_violation":
      if (state.revision) return "Revision is outside the permitted scope. Review both commits before requesting another verification.";
      return `Blocked due to file scope violation outside allowedPaths or touching forbiddenPaths. Inspect receipt & worktree before retrying.`;
    case "failed_exhausted":
      if (state.execution?.effective === "native") {
        return "Native verification or review failed. Inspect the worktree and receipt before starting a new run.";
      }
      return `Exhausted maxRepairRounds (${state.repairRound}). Inspect runs/${state.runId}/logs/ and escalate or refine WorkOrder.`;
    default:
      return `Run ended with error: ${state.error ?? "unknown error"}. Check runs/${state.runId}/state.json.`;
  }
}

export function writeRunReceipt(
  runDir: string,
  state: RunState,
  spec: WorkOrder,
  changedFiles: string[],
  scopeViolations: string[],
  ledgerPath?: string
): RunReceipt {
  const finishedAt = new Date().toISOString();
  const durationMs = Math.max(0, Date.parse(finishedAt) - Date.parse(state.startedAt));
  const finalStatus: Exclude<RunState["status"], "running"> =
    state.status === "running" ? "failed_error" : state.status;

  const visualAcceptance = initialVisual(state, changedFiles);
  const receipt: RunReceipt = {
    apiVersion: "software-factory/v1",
    kind: "RunReceipt",
    ...(state.checkpoint ? { checkpoint: state.checkpoint } : {}),
    requirementId: state.requirementId,
    revision: state.revision,
    targetProof: targetProof(state),
    workflowVersion: state.workflowVersion,
    dependencyRuns: state.dependencyRuns,
    resourceId: state.resourceId,
    ...(state.execution ? { execution: state.execution } : {}),
    ...(state.nativeAttempt ? { nativeAttempt: state.nativeAttempt } : {}),
    executionNodes: state.executionNodes,
    confirmations: state.confirmations,
    operatorActions: state.operatorActions,
    waitingMs: state.waitingMs ?? 0,
    executionMs: Math.max(0, durationMs - (state.waitingMs ?? 0)),
    wait: state.wait,
    evidence: {
      local: state.status === "passed" ? "passed" : state.wait ? "pending" : "failed",
      delivery: "unknown", live: "unknown",
    },
    runId: state.runId,
    ...(state.factoryId ? { factoryId: state.factoryId } : {}),
    ...(state.projectId ? { projectId: state.projectId } : {}),
    ...(state.pipelineId ? { pipelineId: state.pipelineId } : {}),
    specId: state.specId,
    status: finalStatus,
    riskLevel: spec.metadata.riskLevel,
    startedAt: state.startedAt,
    finishedAt,
    durationMs,
    workspace: {
      targetRepo: state.targetRepo,
      baseBranch: state.baseBranch,
      worktreeBranch: state.worktreeBranch,
      worktreePath: state.worktreePath,
      commitSha: state.commitSha,
      changedFiles,
      scopeViolations,
    },
    checks: state.lastChecks,
    reviewProof: state.reviewProof,
    review: state.lastReview,
    repairRounds: state.repairRound,
    providersUsed: Array.from(new Set(state.providersUsed)),
    warnings: state.warnings,
    ...(visualAcceptance ? { visualAcceptance } : {}),
    nextAction: visualAcceptance?.required && state.status === "passed"
      ? "Local verification passed. Delivery blocked until lane screenshots are compared with UX and reviewed by a human."
      : computeNextAction(state, spec),
  };

  writeJsonAtomic(path.join(runDir, "receipt.json"), receipt);

  if (ledgerPath) {
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    const entry = {
      ts: finishedAt,
      runId: receipt.runId,
      ...(receipt.factoryId ? { factoryId: receipt.factoryId } : {}),
      ...(receipt.projectId ? { projectId: receipt.projectId } : {}),
      ...(receipt.pipelineId ? { pipelineId: receipt.pipelineId } : {}),
      specId: receipt.specId,
      requirementId: receipt.requirementId,
      wait: receipt.wait,
      executionMs: receipt.executionMs,
      waitingMs: receipt.waitingMs,
      status: receipt.status,
      riskLevel: receipt.riskLevel,
      durationMs: receipt.durationMs,
      repairRounds: receipt.repairRounds,
      providersUsed: receipt.providersUsed,
      branch: receipt.workspace.worktreeBranch,
      commitSha: receipt.workspace.commitSha,
      changedFilesCount: receipt.workspace.changedFiles.length,
      checksPassed: receipt.checks.filter((c) => c.passed).length,
      checksTotal: receipt.checks.length,
      reviewApproved: receipt.review ? receipt.review.approved : null,
      receiptPath: path.join(runDir, "receipt.json"),
    };
    fs.appendFileSync(ledgerPath, JSON.stringify(entry) + "\n", "utf8");
  }

  return receipt;
}
