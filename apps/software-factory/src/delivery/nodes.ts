import { checkDependencies } from "../engine/orchestrator.js";
import type { FactoryConfig, NodeInstance, RunProgress, RunState, SessionDetail } from "../types.js";

function elapsed(start?: string, end?: string) {
  if (!start || !end) return undefined;
  const duration = Date.parse(end) - Date.parse(start);
  return Number.isFinite(duration) ? Math.max(0, duration) : undefined;
}

// Project the durable records. Reading a session never schedules a node or increments its attempts.
export function nodeInstances(state: RunState, progress?: RunProgress, stale = false): NodeInstance[] {
  const { runId, wait } = state;
  const rows: NodeInstance[] = (state.nodes ?? []).map(node => {
    const { nodeId, kind, startedAt, finishedAt, decisionResult } = node;
    const evidenceRefs = node.attempts.filter(a => a.artifactDir && node.roleId)
      .map(a => `roles/${node.roleId}/attempt-${a.attempt}/result.json`);
    if (node.verificationRef) evidenceRefs.push(node.verificationRef);
    if (decisionResult) evidenceRefs.push("decisions/intake-1.json");
    if (nodeId === "gate" && state.commitSha) evidenceRefs.push(state.commitSha);
    if (nodeId === "verify-r" + (state.repairRound + 1) && state.lastChecks.length) evidenceRefs.push("state.json#lastChecks");
    const waiting = (wait?.reason === "decision_gate_escalation" && nodeId === "decision:intake") ||
      (wait?.reason === "builder_input" && nodeId === wait.nodeId);
    return {
      runId, nodeId, kind, startedAt, finishedAt, evidenceRefs,
      status: stale && (node.stage === "verify" || node.stage === "gate") ? "stale" : node.status,
      executor: node.assignedProvider ?? node.roleId ?? decisionResult?.unitId ?? "factory",
      attempts: node.invocationCount ?? (node.attempts.length || (startedAt && node.status !== "skipped" ? 1 : 0)),
      durationMs: decisionResult?.elapsedMs ?? elapsed(startedAt, finishedAt),
      ...(waiting ? { waitReason: wait.reason, waitingFor: ["human"] } : {}),
    };
  });
  if (wait && !wait.nodeId && !["decision_gate_escalation", "dependencies"].includes(wait.reason)) {
    rows.push({
      runId, nodeId: state.currentStage, kind: "agent", status: "waiting", attempts: 0, evidenceRefs: [],
      waitReason: wait.reason, waitingFor: wait.gaps.length ? wait.gaps.map(g => g.owner) : ["human"],
    });
  }
  for (const node of state.executionNodes ?? []) {
    const { id: nodeId, kind } = node;
    const base = { runId, nodeId, kind };
    if (kind === "pipeline" || kind === "delivery") {
      const observations = progress?.observations.filter(o => o.event.nodeId === nodeId &&
        o.event.runId === runId && o.event.receiptDigest === progress.receiptDigest) ?? [];
      const latest = observations.at(-1);
      const effective = progress?.pipeline?.find(p => p.nodeId === nodeId);
      const review = latest?.confirmation?.status;
      const held = kind === "delivery" && progress?.visualAcceptance?.required &&
        (!progress.visualAcceptance.cleared || (latest && latest.visualDigest !== progress.visualAcceptance.evidenceDigest));
      const status = stale ? "stale" : state.status !== "passed" || held ? "blocked"
        : kind === "pipeline" ? effective?.status ?? "waiting"
        : review && review !== "confirmed" ? review : latest?.event.status ?? "waiting";
      const waiting = ["blocked", "waiting", "review", "unknown", "running", "stale"].includes(status) ||
        (node.kind === "pipeline" && node.live && status === "succeeded");
      const { startedAt, finishedAt } = latest ?? {};
      rows.push({
        ...base, status, attempts: observations.length, startedAt, finishedAt, durationMs: elapsed(startedAt, finishedAt),
        executor: latest ? "host" : undefined,
        evidenceRefs: !latest || ["blocked", "waiting", "stale"].includes(status) ? [] : [latest.event.evidenceRef],
        ...(waiting ? { waitReason: status === "review" ? "node_review" : status === "stale" ? "recheck"
          : status === "blocked" ? "dependencies" : "observation",
          waitingFor: [status === "review" ? "human" : status === "blocked" ? "upstream" : "host"] } : {}),
      });
      continue;
    }
    const confirmation = state.confirmations?.[nodeId];
    const upstream = node.kind === "work_order" ? state.dependencyRuns?.[node.specId] : undefined;
    const resource = kind === "resource" ? state.resourceId : undefined;
    const waiting = wait && (wait.nodeId === nodeId || (node.kind === "work_order" &&
      wait.reason === "dependencies" && wait.gaps.some(g => g.inputs.includes(node.specId))));
    const { startedAt, finishedAt } = state.executionTimings?.[nodeId] ?? {};
    const invalid = stale && Boolean(upstream);
    const approval = state.approvalHistory?.findLast(a => a.nodeId === nodeId && a.decidedAt);
    rows.push({
      ...base, startedAt, finishedAt, durationMs: elapsed(startedAt, finishedAt),
      status: invalid ? "stale" : waiting ? "waiting" : confirmation?.status ?? "pending",
      executor: approval?.source ?? resource ?? (confirmation?.source === "human" ? "human" : confirmation?.decision?.unitId ?? upstream),
      attempts: confirmation ? 1 : 0,
      evidenceRefs: invalid ? [] : [upstream, resource, approval?.evidenceRef, confirmation && "state.json#confirmations/" + nodeId]
        .filter((s): s is string => Boolean(s)),
      ...(waiting ? { waitReason: wait.reason, waitingFor: wait.reason === "node_review" ? ["human"]
        : node.kind === "work_order" ? [node.specId] : wait.gaps.map(g => g.owner) } : {}),
    });
  }
  const visual = progress?.visualAcceptance;
  if (visual) rows.push({
    runId, nodeId: "visual-acceptance", kind: "visual", status: stale ? "stale" : visual.status,
    attempts: visual.decision ? 1 : 0, executor: visual.decision?.actorId,
    evidenceRefs: stale ? [] : visual.evidence?.captures.map(c => c.screenshotRef) ?? [],
    ...(!visual.cleared ? { waitReason: visual.reason, waitingFor: ["human"] } : {}),
  });
  return rows;
}

export function decorateNodes(detail: Pick<SessionDetail, "state" | "progress" | "nodeInstances" | "staleChecks" | "evidenceStale">,
  runDir: string, config: FactoryConfig,
  projectsDir?: string, pipelinesDir?: string) {
  const { state, progress } = detail;
  let stale = Boolean(detail.staleChecks?.length);
  if (state.dependencyRuns) {
    try {
      checkDependencies(runDir, state, config, projectsDir, pipelinesDir);
    } catch {
      // An unreadable or superseded dependency cannot establish current delivery.
      stale = true;
    }
  }
  detail.evidenceStale = stale;
  if (stale && progress) {
    if (progress.visualAcceptance) Object.assign(progress.visualAcceptance, {
      status: "blocked", cleared: false, realE2E: false, reason: "stale_verification",
    });
    progress.delivery = progress.live = "unknown";
    progress.pipeline = progress.pipeline?.map(({ nodeId }) => ({ nodeId, status: "blocked" }));
  }
  detail.nodeInstances = nodeInstances(state, progress, stale);
}
