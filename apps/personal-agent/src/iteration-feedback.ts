import { digest } from "../../software-factory/dist/src/state/actions.js";
import { diagnoseTrace } from "../../software-factory/dist/src/trace/analytics.js";
import type { TraceDetail } from "../../software-factory/dist/src/trace/api.js";
import { safeTraceId } from "../../software-factory/dist/src/trace/model.js";
import { projectTrace } from "../../software-factory/dist/src/trace/project.js";
import { assertCompleted } from "./sf.ts";
import { check, type Task } from "./store.ts";

function identity(task: Task) {
  const link = task.delegation;
  check(link?.system === "sf", "trace_identity_mismatch");
  const { factoryId, projectId, callerId } = link.scope;
  const key = digest([factoryId, projectId, callerId, link.requirementId, link.revision]).slice(0, 40);
  const runId = "pa-" + key;
  const factory = safeTraceId(factoryId), project = safeTraceId(projectId);
  return { factoryId: factory, projectId: project, runId, specId: runId, requirementId: "req-" + key,
    traceId: "trace:" + digest([factory, project, runId]) };
}

export function iterationRunId(task: Task) {
  return identity(task).runId;
}

type Kind = "owner_unconfirmed" | "receipt_gap" | "coverage" | "failure" | "repair" | "retry";
type Candidate = { kind: Kind; fingerprint: string; evidenceSeq: number[]; retest: string[] };

export function iterationFeedback(task: Task, detail: TraceDetail) {
  const ids = identity(task);
  const { runId, traceId } = ids;
  const { summary, events, coverage, projection } = detail;
  const keys = Object.keys(ids) as (keyof typeof ids)[];
  for (const row of [summary, ...events]) {
    check(keys.every(k => row[k] === ids[k]), "trace_identity_mismatch");
  }
  const candidates: Candidate[] = [];
  function suggest(kind: Kind, evidenceSeq: number[], requirement: string) {
    candidates.push({ kind, fingerprint: digest([traceId, kind, evidenceSeq]), evidenceSeq,
      retest: ["same_acceptance_criteria", "complete_trace", "matched_receipt", requirement] });
  }
  // The SDK may return a page of events alongside the entire projection.
  const clean = (c: typeof coverage) => c.complete && !c.legacy && !c.pending && !c.issues.length &&
    !c.gaps.length && c.lastSeq === events.length && c.liveness !== "unconfirmed";
  const root = events.findLast(e => e.kind === "run" && e.spanId === "run");
  const observed = projectTrace(events);
  if (!clean(coverage) || !clean(summary.coverage) || projection.seq !== events.length ||
      projection.issues.length || projection.gaps.length || observed.issues.length || observed.gaps.length ||
      events[0]?.type !== "run.created" || events[0].source !== "engine" ||
      !events.every((e, i) => e.seq === i + 1) || root?.source !== "engine" ||
      !["passed", "failed", "rejected", "cancelled", "blocked"].includes(root.status) ||
      root.status !== summary.status || observed.status !== summary.status || projection.status !== summary.status) {
    if (coverage.liveness === "unconfirmed" || summary.coverage.liveness === "unconfirmed") {
      suggest("owner_unconfirmed", events.slice(-1).map(e => e.seq), "reconcile_original_worker");
    } else suggest("coverage", [], "fetch_full_terminal_trace");
    return { runId, traceId, coverage: "unknown", receipt: "unknown", candidates,
      metrics: { build: null, review: null, repair: null, retry: null, failures: null, waitingMs: null } } as const;
  }
  let receipt: "matched" | "unknown" = "unknown";
  if (task.status === "completed") {
    check(task.delegation?.system === "sf", "trace_identity_mismatch");
    const rows = task.evidence as Parameters<typeof assertCompleted>[1];
    assertCompleted(task.delegation, rows);
    const proof = rows[0]!;
    check(proof.runId === runId, "trace_identity_mismatch");
    const artifact = events.findLast(e => e.type === "receipt.written");
    check(artifact?.source === "engine" && artifact.kind === "artifact" && artifact.status === "passed" &&
      artifact.outputDigest === proof.receiptDigest && artifact.seq < root.seq &&
      root.type === "run.passed" && root.status === "passed" && root.local === "passed" &&
      root.evidenceRefs?.includes("receipt:" + proof.receiptDigest), "trace_receipt_mismatch");
    receipt = "matched";
  } else if (root.type === "run.passed" && root.status === "passed") {
    const artifact = events.findLast(e => e.source === "engine" && e.type === "receipt.written");
    suggest("receipt_gap", artifact ? [artifact.seq, root.seq] : [root.seq], "refresh_original_run");
  }
  const starts = events.filter(e => e.source === "engine" && e.kind === "agent" &&
    e.type === "agent.started" && e.status === "running");
  const stage = (name: string) => starts.filter(e => e.stage === name).map(e => e.seq);
  const repairs = stage("repair");
  // A route decision can be interrupted before the replacement agent starts.
  const routes = new Map(events.filter(e => e.source === "engine" && e.kind === "decision" &&
    e.type === "dispatch.retry" && e.status === "confirmed").map(e => [e.spanId, e]));
  const retries = starts.filter(e => e.previousSpanId && e.links?.some(id => {
    const route = routes.get(id);
    return route && route.seq < e.seq && route.links?.includes(e.previousSpanId!);
  })).map(e => e.seq);
  const failures = observed.spans.filter(s => s.status === "failed" || s.status === "rejected").map(s => s.seq);
  const failureMode = diagnoseTrace({ ...detail, projection: observed }).failureMode;
  if (failures.length) suggest("failure", failures, "resolve_" + (failureMode ?? "failed_spans"));
  if (repairs.length) suggest("repair", repairs, "compare_repair_count");
  if (retries.length) suggest("retry", retries, "compare_retry_count");
  const waitingMs = typeof root.waitingMs === "number" && Number.isFinite(root.waitingMs) &&
    root.waitingMs >= 0 ? root.waitingMs : null;
  return { runId, traceId, coverage: "complete", receipt, candidates,
    metrics: { build: stage("build").length, review: stage("review").length, repair: repairs.length,
      retry: retries.length, failures: failures.length, waitingMs } } as const;
}
