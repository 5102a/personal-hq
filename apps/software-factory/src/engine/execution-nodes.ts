import type { ApprovalRequest } from "../delivery/approvals.js";
import { authorizationRequest, readAuthorization, validDecisionExpiry } from "../state/authorization.js";
import fs from "node:fs";
import path from "node:path";
import { appendTrace } from "../trace/store.js";
import { executeDecisionGate } from "../decision/engine.js";
import { claim, digest } from "../state/actions.js";
import type { ExecutionNode, FactoryConfig, NodeConfirmation, RunState } from "../types.js";
import { loadRunState } from "./gate.js";

export function nodePolicyDigest(config: FactoryConfig) {
  return digest([config.decisionGates, config.decisionUnits]);
}

export function nodeDecisionSpanId(nodeId: string, attempt: number) {
  return "decision:node:" + digest(nodeId).slice(0, 24) + ":" + attempt;
}

interface NodeTrace {
  runDir: string;
  parentSpanId: string;
  nodeId: string;
  attempt: number;
  links?: string[];
}

export async function confirmExecutionNode(
  node: ExecutionNode,
  config: FactoryConfig,
  facts: Record<string, unknown>,
  trace?: NodeTrace
): Promise<NodeConfirmation> {
  if (!trace) return confirm(node, config, facts);
  const { runDir, parentSpanId, nodeId, attempt, links } = trace;
  const spanId = nodeDecisionSpanId(nodeId, attempt);
  const common = {
    kind: "decision", spanId, parentSpanId, links, attempt, source: "verifier",
    nodeId: /^[a-z][a-z0-9_-]{1,63}$/.test(nodeId) ? nodeId : undefined,
  } as const;
  appendTrace(runDir, {
    ...common, type: "decision.started", status: "running", sourceEventId: spanId + ":running",
  });
  const started = Date.now();
  let costUsd: number | undefined;
  const result = await confirm(node, config, facts, cost => { costUsd = cost ?? undefined; });
  const reason = result.source === "human" ? (node.decisionGate ? "policy_review" : "human_required")
    : result.source === "model" ? (result.status === "review" ? "model_review" : "model_confirmed")
    : "evidence_confirmed";
  appendTrace(runDir, {
    ...common, type: "decision." + result.status, status: result.status, reason, costUsd,
    durationMs: Math.max(0, Date.now() - started), sourceEventId: spanId + ":" + result.status,
  });
  return result;
}

async function confirm(
  node: ExecutionNode,
  config: FactoryConfig,
  facts: Record<string, unknown>,
  onCost?: (cost: number | null) => void
): Promise<NodeConfirmation> {
  if (!node.decisionGate) {
    return node.kind === "approval"
      ? { status: "review", source: "human" }
      : { status: "confirmed", source: "evidence" };
  }
  const gate = config.decisionGates?.[node.decisionGate];
  const review = { status: "review", source: "human" } as const;
  if (!gate || !config.decisionUnits || gate.downstream === "gate" ||
      (gate.downstream !== undefined && !["verified_search", "advisory"].includes(gate.downstream))) return review;
  const threshold = gate.minConfidence ?? 0.8;
  if (!Number.isFinite(threshold) || threshold < 0.5 || threshold > 1) return review;
  try {
    const result = await executeDecisionGate({
      gate, units: config.decisionUnits,
      item: { id: node.id, evidence: "ready", state: JSON.stringify({ nodeId: node.id, kind: node.kind, facts }) },
    });
    onCost?.(result.knownCostUsd);
    const { unitId, status, confidence, callsUsed } = result;
    const positive = status === "decided" && result.decision === true && !result.needsReview &&
      callsUsed > 0 && confidence !== undefined && confidence >= threshold && confidence <= 1;
    return {
      status: positive ? "confirmed" : "review", source: "model",
      decision: { unitId, status, confidence, callsUsed },
    };
  } catch {
    return review;
  }
}

export function dependencyRuns(
  runDir: string, state: RunState, current: (upstream: RunState) => boolean
) {
  const parents = (s: RunState) => (s.executionNodes ?? []).filter(n => n.kind === "work_order");
  const required = parents(state);
  if (!required.length) return { runs: undefined, missing: [] };
  const root = path.dirname(runDir);
  const latest = new Map<string, RunState>();
  for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.name === state.runId) continue;
    const location = path.join(root, dir.name);
    if (!fs.existsSync(path.join(location, "state.json"))) continue;
    const other = loadRunState(location);
    if (other.factoryId !== state.factoryId || other.configPath !== state.configPath ||
        other.projectId !== state.projectId || other.requirementId !== state.requirementId ||
        other.runId !== dir.name) continue;
    const prior = latest.get(other.specId);
    if (!prior || other.startedAt > prior.startedAt ||
        (other.startedAt === prior.startedAt && other.status !== "passed")) latest.set(other.specId, other);
  }
  const visiting = new Set([state.specId]);
  const ready = new Map<string, boolean>();
  const check = (id: string): boolean => {
    if (visiting.has(id)) throw new Error(`Cyclic work order dependency: ${id}`);
    if (ready.has(id)) return ready.get(id)!;
    const other = latest.get(id);
    if (!other) return false;
    visiting.add(id);
    let validParents = true;
    for (const p of parents(other)) {
      if (!check(p.specId) || other.dependencyRuns?.[p.specId] !== latest.get(p.specId)?.runId) validParents = false;
    }
    visiting.delete(id);
    const valid = validParents && other.status === "passed" && other.baseSha === state.baseSha &&
      other.targetRepo === state.targetRepo && current(other);
    ready.set(id, valid);
    return valid;
  };
  const missing = required.filter(n => !check(n.specId)).map(n => n.specId);
  const runs = missing.length ? undefined : Object.fromEntries(required.map(n => [n.specId, latest.get(n.specId)!.runId]));
  if (state.dependencyRuns && (!runs || digest(runs) !== digest(state.dependencyRuns))) {
    throw new Error("Dependency run changed or expired. Replan as a new run.");
  }
  return { runs, missing };
}

export function validBuildGrant(state: RunState, dir: string, grant: ApprovalRequest) {
  if (grant.status !== "approved" || (grant.expiresAt !== undefined && !validDecisionExpiry(grant.expiresAt))) return false;
  const proof = grant.authorization;
  if (!proof) return state.approvalProvenance !== "strict";
  const active = readAuthorization(dir, proof.requestDigest);
  return active?.grantRef === proof.grantRef && !active.revokedAt && validDecisionExpiry(active.expiresAt) &&
    authorizationRequest(state, grant).requestDigest === proof.requestDigest;
}

// Intake approval has already been consumed by planning. Only unconsumed build grants
// need to survive subsequent node waits, resource contention and host restarts.
export function expiredBuildGrant(state: RunState, dir: string) {
  const latest = new Map(state.approvalHistory?.filter(a => a.status === "approved")
    .map(a => [a.scope, a]));
  for (const grant of latest.values()) {
    if (validBuildGrant(state, dir, grant)) continue;
    if (grant.reason === "yellow_gate_approval" && state.approved) return grant;
    if (grant.reason === "node_review" && grant.nodeId &&
        state.confirmations?.[grant.nodeId]?.status === "confirmed") return grant;
  }
  return undefined;
}

export function matchingResources(config: FactoryConfig, capabilities: string[]) {
  return Object.entries(config.runtime.resources ?? {})
    .filter(([, r]) => r.enabled !== false && (!r.expiresAt || Date.parse(r.expiresAt) > Date.now()) &&
      capabilities.every(c => r.capabilities.includes(c)))
    .sort(([id, a], [other, b]) => a.capabilities.length - b.capabilities.length || id.localeCompare(other))
    .map(([id]) => id);
}

export function resourceLockPath(homeDir: string, id: string) {
  return path.join(homeDir, "resources", digest(id) + ".lock");
}

export function reserveResource(homeDir: string, ids: string[]) {
  for (const id of ids) {
    try {
      return { id, release: claim(resourceLockPath(homeDir, id), false) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" && (err as Error).message !== "Target already in use") throw err;
    }
  }
  return undefined;
}
