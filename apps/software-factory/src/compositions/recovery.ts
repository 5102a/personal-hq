import { getTransitiveDependents, validateDag } from "../parallel/dag.js";
import { digest } from "../state/actions.js";
import type { FlowProbe, FlowRuntimeOptions } from "./runtime.js";
import type { RecordState } from "./store.js";
import {
  FlowError, type FlowIssue, type FlowNode, type FlowNodeState, type FlowRetryPreview,
  type FlowRun, type FlowRunScope, type FlowStatus,
} from "./types.js";

export interface FlowDiagnostic extends FlowIssue {
  nodePath: string;
  attempt: number;
  firstEvidenceRef?: string;
  latestEvidenceRef?: string;
  blockedNodes: string[];
  retryMode: "retry" | "readback_only" | "resume" | "replan";
}

export interface FlowTraceEntry {
  sessionId?: string;
  id: string;
  nodePath: string;
  attempt: number;
  leaseEpoch: number;
  status: FlowStatus;
  code?: string;
  evidenceRef?: string;
  firstEvidenceRef?: string;
  activeMs?: number;
  startedAt: string;
  finishedAt?: string;
}

export interface FlowExplanation extends FlowRunScope {
  revision: number;
  status: FlowStatus;
  issues: FlowDiagnostic[];
  trace: FlowTraceEntry[];
}

export function issue(code: string, nextAction: string): FlowIssue {
  return { code, owner: "operator", nextAction };
}

export function nodeAt(run: FlowRun, path: string) {
  const state = run.nodes.find(n => n.nodePath === path);
  if (!state) throw new FlowError("NODE_NOT_FOUND", "Unknown node path.");
  return state;
}

export function waiting(status: FlowStatus) {
  return status === "waiting_input" || status === "waiting_approval";
}

export function elapsed(state: RecordState, now: number) {
  const end = Math.min(now, Math.max(...Object.values(state.leases).map(l => l.expiresAt)));
  return state.run.activeMs + (state.activeSince == null ? 0 : Math.max(0, end - state.activeSince));
}

export function limit(state: RecordState, now: number) {
  const run = state.run;
  if (run.deadlineAt && now >= Date.parse(run.deadlineAt)) return issue("DEADLINE_EXPIRED", "Start a new plan with a valid deadline.");
  if (elapsed(state, now) >= run.maxActiveMs) return issue("BUDGET_EXHAUSTED", "Review the execution budget before replanning.");
}

function inspect(run: FlowRun, node: FlowNode, probe: FlowRuntimeOptions["probe"]): FlowProbe {
  const values = Object.values(node.with).sort().map(ref => {
    const [source, key] = ref.split(".");
    if (source !== "input" && nodeAt(run, source!).status === "skipped") {
      throw new FlowError("INVALID_CONDITION", "Skipped observations cannot supply outputs.");
    }
    const outputs = source === "input" ? run.plan.request.inputs : nodeAt(run, source!).attempts.at(-1)?.outputs;
    return outputs?.[key!];
  });
  if (values.some(v => !v)) return {
    inputDigest: digest(values),
    gap: { status: "waiting_input", issue: issue("INPUT_MISSING", "Supply the missing input and preview a new plan.") },
  };
  const check = probe(run, node);
  const inputDigest = digest([run.plan.planDigest, node.nodePath, check.inputDigest, values, nodeAt(run, node.nodePath).refreshDigest]);
  return { ...check, inputDigest };
}

function dag(run: FlowRun) {
  return run.plan.nodes.map(n => ({ id: n.nodePath, dependsOn: n.needs }));
}

// Only data references affect the digest. An ordering edge still gates readiness.
export function refresh(state: RecordState, now: number, probe: FlowRuntimeOptions["probe"]) {
  const run = state.run;
  const graph = validateDag(dag(run));
  if (!graph.valid || !graph.topoOrder.length) throw new FlowError("INVALID_GRAPH", "Invalid frozen graph.");
  const probes = new Map<string, FlowProbe>();
  const stop = limit(state, now);
  for (const path of graph.topoOrder) {
    const node = run.plan.nodes.find(n => n.nodePath === path)!;
    const n = nodeAt(run, path);
    const last = n.attempts.at(-1);
    n.blockedBy = node.needs.filter(p => !["succeeded", "skipped"].includes(nodeAt(run, p).status));
    n.rootCauseIds = [...new Set(n.blockedBy.flatMap(p => nodeAt(run, p).rootCauseIds))];
    if (n.status === "running" || state.unconfirmed[path]) {
      if (n.status === "reconciling") n.rootCauseIds = [path];
      continue;
    }
    if (n.issue?.code === "APPROVAL_REJECTED") {
      n.rootCauseIds = [path];
      continue;
    }
    if (node.op === "session.v1" && last && (!n.blockedBy.length || state.cancelling)) {
      const p = probe(run, node);
      probes.set(path, p);
      const child = p.session;
      if (last.status === "succeeded" && (child?.status !== "succeeded" || child.evidenceRef !== last.evidenceRef)) {
        n.status = "failed";
        n.issue = issue("SESSION_RECEIPT_CHANGED", "Restore or revalidate the original session receipt.");
        n.validity = "stale";
      } else if (!child) {
        n.status = state.cancelling || waiting(last.status) || last.status === "reconciling" ?
          "reconciling" : p.gap?.status === "failed" ? "failed" : "waiting_input";
        n.issue = p.gap?.issue ?? issue("SESSION_UNKNOWN", "Recheck the existing session binding.");
      } else {
        for (const action of child.sessionActions ?? []) {
          const key = "session-" + action;
          if (!state.events[key]) {
            state.events[key] = "intervention";
            run.interventionCount++;
          }
        }
        if (child.executionMs != null && child.executionMs > (last.activeMs ?? 0)) {
          run.activeMs += child.executionMs - (last.activeMs ?? 0);
          last.activeMs = child.executionMs;
        }
        if (child.evidenceRef && child.evidenceRef !== last.evidenceRef) {
          last.firstEvidenceRef ??= child.evidenceRef;
          last.evidenceRef = child.evidenceRef;
          last.finishedAt = new Date(now).toISOString();
          if (waiting(child.status)) (last.observations ??= []).push({
            evidenceRef: child.evidenceRef, observedAt: last.finishedAt, leaseEpoch: last.leaseEpoch,
          });
        }
        last.status = child.status;
        last.issue = child.issue;
        last.outputs = child.outputs;
        n.status = child.status;
        n.issue = child.issue;
        if (state.cancelling && (waiting(child.status) || child.issue?.code === "SESSION_RUNNING")) {
          n.status = "reconciling";
          n.issue = issue("SESSION_CANCEL_PENDING", "Wait for cancellation of the original session.");
        } else if (state.cancelling && child.issue?.code === "SESSION_CANCELLED") {
          n.status = "cancelled";
          delete n.issue;
        } else if (!state.cancelling && child.status !== "reconciling" && limit(state, now)) {
          n.status = "failed";
          n.issue = limit(state, now);
        }
        n.validity = n.status === "succeeded" ? "valid" : "stale";
      }
      if (n.issue) n.rootCauseIds = [path];
      continue;
    }
    if (state.cancelling) {
      if (!["succeeded", "failed", "skipped"].includes(n.status)) {
        n.status = "cancelled";
        delete n.issue;
      }
      continue;
    }
    if (n.blockedBy.length) {
      if (last) n.validity = "stale";
      n.status = n.blockedBy.some(p => ["blocked", "failed", "reconciling"].includes(nodeAt(run, p).status))
        ? "blocked" : "pending";
      delete n.issue;
      continue;
    }
    delete n.evidenceRef;
    if (node.condition) {
      const { input, equals, decision } = node.condition;
      const value = run.plan.request.inputs?.[input];
      const expected = value === undefined ? "waiting" : value === equals ? "apply" : "not_applicable";
      if (node.op !== "observe" || decision !== expected || node.required !== (decision !== "not_applicable")) {
        throw new FlowError("INVALID_CONDITION", "The frozen input and optional observation must agree.");
      }
      if (decision === "not_applicable") {
        n.status = "skipped";
        n.skipReason = "Frozen input " + input + " does not match the optional observation condition.";
        continue;
      }
      if (decision === "waiting") {
        n.status = stop ? "failed" : "waiting_input";
        n.issue = stop ?? issue("INPUT_MISSING", "Supply the condition input and preview a new plan.");
        n.rootCauseIds = [path];
        continue;
      }
    }
    const p = inspect(run, node, probe);
    probes.set(path, p);
    if (p.approval?.evidenceRef) {
      const { decision, evidenceRef } = p.approval;
      const key = "approval-" + digest([decision, evidenceRef]);
      if (!state.events[key]) {
        state.events[key] = decision;
        run.interventionCount++;
      }
    }
    const expired = last?.expiresAt != null && !(Date.parse(last.expiresAt) > now);
    const changed = last && (last.inputDigest !== p.inputDigest || expired);
    if (changed) n.validity = "stale";
    if (stop && (n.status !== "succeeded" || changed || p.gap)) {
      n.status = "failed";
      n.issue = stop;
    } else if (p.gap && p.gap.status !== "succeeded") {
      n.status = p.gap.status;
      n.evidenceRef = p.gap.evidenceRef;
      n.issue = p.gap.issue ?? issue("INPUT_MISSING", "Check the host prerequisites.");
      if (last) n.validity = "stale";
    } else if (last?.status === "succeeded" && !changed) {
      n.status = "succeeded";
      n.validity = "valid";
      delete n.issue;
    } else if (last?.status === "failed" && state.retryInputs[path] !== p.inputDigest) {
      delete state.retryInputs[path];
      n.status = "failed";
      n.issue = last.issue;
    } else if (last && waiting(last.status) && n.status !== "ready" && !changed &&
        !(node.op === "observe" && now >= Date.parse(last.finishedAt!) + 30_000)) {
      n.status = last.status;
      n.issue = last.issue;
    } else {
      n.status = "ready";
      delete n.issue;
    }
    if (n.issue) n.rootCauseIds = [path];
  }
  const has = (status: FlowStatus) => run.nodes.some(n => n.status === status);
  run.status = has("reconciling") ? "reconciling" : has("running") ? "running" :
    state.cancelling ? "cancelled" : has("ready") ? "ready" : has("failed") ? "failed" :
    has("waiting_approval") ? "waiting_approval" : has("waiting_input") ? "waiting_input" :
    run.nodes.every(n => n.status === "skipped") ? "skipped" :
    run.nodes.every(n => ["succeeded", "skipped"].includes(n.status) && n.validity === "valid") ? "succeeded" : "pending";
  const goal = run.plan.request.goal;
  const proof = run.status === "succeeded" ? "verified" : "unknown";
  run.outcomes = {
    local: goal === "verify" || goal === "develop" ? proof : "not_requested",
    delivery: goal === "delivery" ? proof : "not_requested",
    live: goal === "live" ? proof : "unknown",
  };
  return probes;
}

function mode(run: FlowRun, n: FlowNodeState): FlowDiagnostic["retryMode"] {
  if (n.status === "failed" && n.attempts.at(-1)?.sessionId) return "replan";
  if (["APPROVAL_REJECTED", "ADR_HUMAN_REJECTED", "ADR_DENIED", "ADR_DENIED_CONFLICT",
      "BUDGET_EXHAUSTED", "DEADLINE_EXPIRED", "POLICY_CHANGED", "BINDING_CHANGED",
      "HOLDOUT_CHANGED", "INVALID_RECEIPT", "CANDIDATE_CHANGED"].includes(n.issue?.code ?? "")) return "replan";
  if (n.issue?.code === "INPUT_MISSING" && n.issue.owner === "operator") return "replan";
  if (n.status !== "failed" || n.attempts.at(-1)?.status !== "failed") return "resume";
  return run.plan.nodes.find(d => d.nodePath === n.nodePath)?.op === "observe" ? "readback_only" : "retry";
}

export function explainRun(run: FlowRun, nodePath?: string): FlowExplanation {
  const causes = nodePath ? nodeAt(run, nodePath).rootCauseIds : undefined;
  const issues = run.nodes.filter(n => n.issue && (!causes || causes.includes(n.nodePath))).map(n => ({
    ...n.issue!, nodePath: n.nodePath, attempt: n.attempts.at(-1)?.attempt ?? 0,
    firstEvidenceRef: n.attempts.find(a => a.issue && a.firstEvidenceRef)?.firstEvidenceRef ?? n.evidenceRef,
    latestEvidenceRef: n.evidenceRef ?? n.attempts.at(-1)?.evidenceRef,
    blockedNodes: run.nodes.filter(other => other !== n && other.rootCauseIds.includes(n.nodePath)).map(other => other.nodePath),
    retryMode: mode(run, n),
  }));
  const { factoryId, projectId, rootRunId, revision, status } = run;
  const trace = run.nodes.filter(n => !nodePath || n.nodePath === nodePath || causes?.includes(n.nodePath))
    .flatMap(n => n.attempts.map(a => ({
      id: digest([rootRunId, n.nodePath, a.attempt]), nodePath: n.nodePath, sessionId: a.sessionId,
      attempt: a.attempt, leaseEpoch: a.leaseEpoch, status: a.status, code: a.issue?.code,
      evidenceRef: a.evidenceRef, firstEvidenceRef: a.firstEvidenceRef, activeMs: a.activeMs, startedAt: a.startedAt, finishedAt: a.finishedAt,
    }))).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  return { factoryId, projectId, rootRunId, revision, status, issues, trace };
}

export function retryPreview(run: FlowRun, nodePath: string, probes: Map<string, FlowProbe>): FlowRetryPreview {
  const target = nodeAt(run, nodePath);
  if (run.status === "cancelled" || !["retry", "readback_only"].includes(mode(run, target)) ||
      probes.get(nodePath)?.gap) throw new FlowError("NOT_RETRYABLE", "Only a settled failure can be retried.");
  const dependents = getTransitiveDependents(dag(run), nodePath);
  const preview: FlowRetryPreview = {
    rootRunId: run.rootRunId, revision: run.revision, nodePath, retryDigest: "",
    redo: [], keep: [], waiting: [], blocked: [],
  };
  for (const n of run.nodes) {
    if (n === target || n.status === "ready" && n.validity === "stale") preview.redo.push(n.nodePath);
    else if (n.status === "succeeded" || n.status === "skipped") preview.keep.push(n.nodePath);
    else if (waiting(n.status) || n.status === "reconciling") preview.waiting.push(n.nodePath);
    else preview.blocked.push(n.nodePath);
  }
  preview.retryDigest = digest([preview, dependents, [...probes].map(([path, p]) => [path, p.inputDigest, p.gap?.status, p.approval?.decision, p.approval?.evidenceRef])]);
  return preview;
}
