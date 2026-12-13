import fs from "node:fs";
import path from "node:path";
import type { RunReceipt, RunState, WorkOrder } from "../types.js";

export function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, filePath);
}

export function saveRunState(runDir: string, state: RunState): void {
  state.updatedAt = new Date().toISOString();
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
  switch (state.status) {
    case "passed":
      return spec.governance?.autoMergeOnGreen && spec.metadata.riskLevel === "green"
        ? `All gates passed on branch '${state.worktreeBranch}' (${state.commitSha ?? "uncommitted"}). Ready for green-light merge.`
        : `All gates passed on branch '${state.worktreeBranch}' (${state.commitSha ?? "uncommitted"}). Inspect receipt & diff, then merge or open PR.`;
    case "paused_for_approval":
      return `Yellow-gate approval required before BUILD. Review plan at runs/${state.runId}/plan.json and run: sf resume ${state.runId} --approve`;
    case "blocked_red_gate":
      return `Blocked by red-gate governance policy (riskLevel=red). Explicit human execution/sign-off required.`;
    case "cancelled":
      return `Session cancelled by operator. Inspect runs/${state.runId}/state.json or start a new session.`;
    case "failed_scope_violation":
      return `Blocked due to file scope violation outside allowedPaths or touching forbiddenPaths. Inspect receipt & worktree before retrying.`;
    case "failed_exhausted":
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

  const receipt: RunReceipt = {
    apiVersion: "software-factory/v1",
    kind: "RunReceipt",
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
    review: state.lastReview,
    repairRounds: state.repairRound,
    providersUsed: Array.from(new Set(state.providersUsed)),
    warnings: state.warnings,
    nextAction: computeNextAction(state, spec),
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
