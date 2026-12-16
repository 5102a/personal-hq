import fs from "node:fs";
import path from "node:path";
import { digest } from "../state/actions.js";
import type { RunReceipt, RunState, SessionSummary } from "../types.js";
import { waitingRequests, matchesWaitingReceipt } from "./approvals.js";

export interface AvailableActions {
  kind: "preview" | "approval" | "compare" | "superseded" | "unavailable";
  nextAction: string;
  relatedRunId?: string;
  receiptDigest?: string;
}

type Scope = Pick<RunState, "factoryId" | "projectId" | "requirementId" | "specId" | "pipelineId" | "revision">;

function scope(s: Scope): string {
  return JSON.stringify([s.factoryId, s.projectId, s.requirementId, s.specId, s.pipelineId, s.revision?.unitId]);
}

// Only a comparison hint. A newer sibling (including a rerun) cannot retire this one.
export function latestPasses(rows: SessionSummary[]) {
  const result = new Map<string, SessionSummary>();
  for (const row of rows) {
    if (row.status !== "passed" || !row.requirementId || !row.projectId) continue;
    const previous = result.get(scope(row));
    if (!previous || Date.parse(row.startedAt) > Date.parse(previous.startedAt)) result.set(scope(row), row);
  }
  return result;
}

export function resolveAvailableActions(
  state: RunState, receipt: RunReceipt | null, newer?: Pass, supersededBy?: string,
): AvailableActions {
  const unavailable: AvailableActions = { kind: "unavailable", nextAction: "等待快照不完整或已失效，请核对原件并重新规划。" };
  if (supersededBy) return { kind: "superseded", relatedRunId: supersededBy, nextAction: "计划已由 " + supersededBy + " 替代，仅供查阅。" };
  const matches = receipt && matchesWaitingReceipt(state, receipt);
  if (state.wait?.reason === "dry_run_plan_only") {
    return { kind: "preview", ...(matches && { receiptDigest: digest(receipt) }),
      nextAction: "仅计划预览。请查看计划和待决事项，申请进入执行时将重新检查准入条件。" };
  }
  if (state.wait?.reason === "yellow_gate_approval" && newer && scope(state) === scope(newer) &&
      newer.status === "passed" && Date.parse(newer.startedAt) > Date.parse(state.startedAt)) {
    return { kind: "compare", relatedRunId: newer.sessionId,
      nextAction: "已有后续运行 " + newer.sessionId + " 本地通过，请先比较两次运行并确认是否仍需单独处理。" };
  }
  if (!matches) return unavailable;
  const request = waitingRequests(state, receipt)
    .find(row => row.status === "pending" && row.approvalId === state.wait?.approvalId);
  if (!request || (request.expiresAt !== undefined && !(Date.parse(request.expiresAt) > Date.now()))) return unavailable;
  return { kind: "approval", receiptDigest: request.receiptDigest, nextAction: receipt.nextAction };
}

type Pass = Scope & Pick<SessionSummary, "sessionId" | "startedAt" | "status">;

function newerPass(dir: string, state: RunState): Pass | undefined {
  if (state.wait?.reason !== "yellow_gate_approval" || !state.projectId || !state.requirementId) return;
  const root = path.dirname(dir);
  let latest: Pass | undefined;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === state.runId) continue;
    try {
      const other: RunState = JSON.parse(fs.readFileSync(path.join(root, entry.name, "state.json"), "utf8"));
      if (other.status !== "passed" || other.runId !== entry.name || scope(other) !== scope(state) ||
          !(Date.parse(other.startedAt) > Date.parse(latest?.startedAt ?? state.startedAt))) continue;
      latest = { ...other, sessionId: other.runId };
    } catch { /* Ignore unrelated or incomplete run directories. */ }
  }
  return latest;
}

// Optional trusted host evidence is read-only here. An invalid link must not enable either operation.
export function waitingActions(dir: string, state: RunState, passes?: ReturnType<typeof latestPasses>): AvailableActions {
  try {
    const newer = passes ? passes.get(scope(state)) : newerPass(dir, state);
    const read = (file: string) => {
      if (!fs.lstatSync(file).isFile()) throw new Error("Invalid evidence file");
      return JSON.parse(fs.readFileSync(file, "utf8"));
    };
    const snapshot = path.join(dir, "receipt.json");
    const receipt = fs.existsSync(snapshot) ? read(snapshot) as RunReceipt : null;
    const file = path.join(dir, "supersession.json");
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return resolveAvailableActions(state, receipt, newer);
    const link = read(file);
    const id = link.replacementRunId;
    if (!receipt || !matchesWaitingReceipt(state, receipt) || !state.projectId || !state.requirementId ||
        typeof id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,255}$/.test(id) || id === state.runId ||
        link.runId !== state.runId || link.receiptDigest !== digest(receipt) || typeof link.evidenceRef !== "string" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(link.evidenceRef)) throw new Error("Invalid replacement");
    const other = path.join(path.dirname(dir), id);
    if (!fs.lstatSync(other).isDirectory()) throw new Error("Invalid replacement");
    const replacement: RunReceipt = read(path.join(other, "receipt.json"));
    if (replacement.runId !== id || scope(replacement) !== scope(state) ||
        link.replacementReceiptDigest !== digest(replacement)) throw new Error("Stale replacement");
    return resolveAvailableActions(state, receipt, newer, id);
  } catch {
    return { kind: "unavailable", nextAction: "等待回执或替代依据不可核实，请检查原件。" };
  }
}
