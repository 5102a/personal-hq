import fs from "node:fs";
import path from "node:path";
import { loadFactoryConfig, resolveEffectiveWorkOrder } from "../config/loader.js";
import { resolveInputs } from "../engine/inputs.js";
import { runSnapshot } from "../engine/snapshot.js";
import { requireReviewProof } from "../engine/review-evidence.js";
import { digest } from "../state/actions.js";
import { history } from "../state/progress.js";
import { readTrace } from "../trace/store.js";
import { projectTrace, type DeliveryActivity } from "../trace/project.js";
import type { ExecutionNode, RunReceipt, RunState, SessionDetail, SideEffectRecord } from "../types.js";
import { inspectRevision } from "../workspace/revision.js";

export interface TargetProof {
  subjectDigest: string;
  inputDigest: string;
  versionsDigest: string;
  nodesDigest: string;
}

export interface TargetContext {
  homeDir?: string;
  projectsDir?: string;
  pipelinesDir?: string;
  configPath?: string;
  factoryId?: string;
}

export interface DeliveryEvidence {
  target: "verified" | "unverified" | "stale";
  reason?: string;
  local: "passed" | "failed" | "pending" | "unknown";
  pipeline: "confirmed" | "pending" | "failed" | "review" | "rolled_back" | "unknown";
  delivery: "confirmed" | "pending" | "failed" | "review" | "unknown";
  live: "confirmed" | "failed" | "review" | "rolled_back" | "unknown";
  environment?: string;
  firstBlocker?: string;
  subjectDigest?: string;
  hostActivity: DeliveryActivity[];
  artifacts: Array<Pick<SideEffectRecord, "id" | "kind" | "nodeId">>;
  gaps: string[];
}

export function targetProof(state: RunState): TargetProof | undefined {
  if (state.status !== "passed" || !state.revision?.changeDigest || !state.inputDigest ||
      !state.lastReview?.approved || state.reviewProof?.status !== "approved" || state.reviewProof.invalidatedBy) return;
  const versionsDigest = digest(state.inputVersions ?? {});
  const nodesDigest = digest(state.executionNodes ?? []);
  const subjectDigest = digest([state.factoryId, state.projectId, state.requirementId, state.specId, state.runId,
    state.pipelineId, state.workflowVersion, state.revision, state.inputDigest, versionsDigest, nodesDigest,
    state.reviewProof.digest, state.lastChecks, state.dependencyRuns]);
  return { subjectDigest, inputDigest: state.inputDigest, versionsDigest, nodesDigest };
}

// Opaque legacy versions retain the old observation protocol. They are not evidence for a Git target.
export function requiresRevision(state: RunState, receipt: RunReceipt | null) {
  return !!(state.revision || receipt?.revision || receipt?.targetProof ||
    [...state.executionNodes ?? [], ...receipt?.executionNodes ?? []].some(n =>
      n.kind === "pipeline" && /^[a-f0-9]{7,64}$/i.test(n.version)));
}

function external(nodes?: ExecutionNode[]) {
  return (nodes ?? []).filter(n => n.kind === "pipeline" || n.kind === "delivery");
}

async function targetIssue(dir: string, state: RunState, receipt: RunReceipt | null, context: TargetContext): Promise<string | undefined> {
  const revision = state.revision;
  if (!receipt?.targetProof || !revision?.changeDigest) return "target_unverified";
  if (state.status !== "passed" || receipt.status !== "passed" || receipt.evidence?.local !== "passed" ||
      state.runId !== path.basename(dir) || receipt.runId !== state.runId || receipt.specId !== state.specId ||
      receipt.projectId !== state.projectId || receipt.factoryId !== state.factoryId || receipt.requirementId !== state.requirementId ||
      receipt.pipelineId !== state.pipelineId || receipt.workflowVersion !== state.workflowVersion ||
      (context.factoryId && context.factoryId !== state.factoryId) || (context.configPath && context.configPath !== state.configPath) ||
      (revision.projectId && revision.projectId !== state.projectId) || receipt.workspace.targetRepo !== state.targetRepo ||
      digest(receipt.revision) !== digest(revision) || digest(receipt.executionNodes ?? []) !== digest(state.executionNodes ?? []) ||
      digest(receipt.targetProof) !== digest(targetProof(state) ?? null) || digest(receipt.checks) !== digest(state.lastChecks) ||
      digest(receipt.review) !== digest(state.lastReview) || digest(receipt.reviewProof ?? null) !== digest(state.reviewProof ?? null) ||
      external(receipt.executionNodes).some(n => n.kind === "pipeline" && n.version !== revision.headSha)) return "target_mismatch";
  const journal = readTrace(dir);
  const root = journal.events.findLast(e => e.kind === "run" && e.spanId === "run");
  if (!journal.coverage.complete || root?.source !== "engine" || root.status !== "passed" || !root.evidenceRefs?.includes("receipt:" + digest(receipt))) {
    return "receipt_unverified";
  }
  try {
    const sealed = new Map(journal.events.filter(e => e.source === "progress" && e.kind === "observation" && e.outputDigest)
      .map(e => [e.spanId, e.outputDigest]));
    const observations = history(dir).observations;
    if (sealed.size !== observations.length ||
        digest([...sealed.values()]) !== digest(observations.map(row => digest(row)))) return "observations_unverified";
  } catch { return "observations_unverified"; }
  try {
    const ref = state.nodes?.find(n => n.nodeId === "verify-r1" && n.status === "passed")?.verificationRef;
    if (!ref) return "checks_unverified";
    requireReviewProof(dir, state, 1, state.lastReview, ref);
  } catch { return "checks_unverified"; }
  try {
    const subject = await inspectRevision(state.targetRepo, revision);
    if (subject.changeDigest !== revision.changeDigest ||
        digest(subject.changedFiles) !== digest(receipt.workspace.changedFiles)) return "change_mismatch";
  } catch { return "revision_unavailable"; }
  try {
    const root = path.dirname(state.configPath);
    const config = loadFactoryConfig(state.configPath, { homeDir: context.homeDir });
    const { project, projectId, spec, pipeline, pipelineId } = resolveEffectiveWorkOrder(state.specPath, config, {
      projectsDir: context.projectsDir ?? path.join(root, "projects"), pipelinesDir: context.pipelinesDir ?? path.join(root, "pipelines"),
    });
    if (projectId !== state.projectId || pipelineId !== state.pipelineId ||
        fs.realpathSync(path.resolve(path.dirname(state.specPath), spec.target.repo)) !== fs.realpathSync(state.targetRepo) ||
        (project && fs.realpathSync(path.resolve(root, project.target.repo)) !== fs.realpathSync(state.targetRepo))) return "repository_mismatch";
    const inputs = resolveInputs(spec, project);
    if (inputs.gaps.length || digest(inputs.versions) !== receipt.targetProof.versionsDigest) return "inputs_stale";
    if (digest(spec.executionNodes ?? []) !== receipt.targetProof.nodesDigest ||
        runSnapshot(state, spec, config, pipeline) !== state.inputDigest) return "policy_or_target_changed";
    // Session reads annotate approval history with current provenance. Compare the durable execution fields.
    const stored: RunState = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
    if (digest(JSON.parse(fs.readFileSync(path.join(dir, "receipt.json"), "utf8"))) !== digest(receipt) ||
        digest({ ...stored, approvalHistory: undefined }) !== digest({ ...state, approvalHistory: undefined })) return "snapshot_changed";
  } catch { return "inputs_unavailable"; }
}

export async function assertDeliveryTarget(dir: string, state: RunState, receipt: RunReceipt, context: TargetContext = {}) {
  if (!requiresRevision(state, receipt)) return;
  const issue = await targetIssue(dir, state, receipt, context);
  if (issue) throw new Error("Stale or unverified delivery target: " + issue);
}

function artifacts(dir: string, state: RunState): DeliveryEvidence["artifacts"] {
  try {
    const file = path.join(dir, "side-effects.json");
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return [];
    const rows: SideEffectRecord[] = JSON.parse(fs.readFileSync(file, "utf8"));
    return rows.filter(row => row.runId === state.runId && row.factoryId === state.factoryId &&
      row.projectId === state.projectId && ["build_artifact", "test_report"].includes(row.kind))
      .map(({ id, kind, nodeId }) => ({ id, kind, ...(nodeId && { nodeId }) }));
  } catch { return []; }
}

export async function decorateDelivery(detail: SessionDetail, dir: string, context: TargetContext) {
  const { state, receipt, progress } = detail;
  const current = state.status === "passed" && receipt?.status === "passed" && state.runId === receipt.runId;
  const guarded = requiresRevision(state, receipt);
  const issue = !current ? "local_incomplete" : detail.evidenceStale ? "inputs_stale"
    : guarded ? await targetIssue(dir, state, receipt, context) : "target_unverified";
  const target = !issue ? "verified" : current && guarded && issue !== "target_unverified" ? "stale" : "unverified";
  if (guarded && current && issue) {
    detail.evidenceStale = true;
    if (progress) {
      if (progress.visualAcceptance) Object.assign(progress.visualAcceptance, {
        status: "blocked", cleared: false, realE2E: false, reason: "stale_verification",
      });
      progress.delivery = progress.live = "unknown";
      progress.pipeline = progress.pipeline?.map(({ nodeId }) => ({ nodeId, status: "blocked" }));
    }
    for (const node of detail.nodeInstances ?? []) {
      if (node.kind === "pipeline" || node.kind === "delivery") {
        node.status = "stale"; node.evidenceRefs = []; node.waitReason = "recheck";
      }
    }
  }
  const nodes = external(receipt?.executionNodes ?? state.executionNodes);
  const pipeline = nodes.filter(n => n.kind === "pipeline");
  const stages = progress?.pipeline ?? [];
  const stalled = pipeline.find((node, index) => {
    const stage = stages[index];
    return !stage || stage.nodeId !== node.id || (node.live ? stage.status !== "live" : stage.status !== "succeeded");
  });
  const stop = stages.find(stage => stage.nodeId === stalled?.id)?.status;
  const failed = stop === "failed" || stop === "rejected";
  const gaps: string[] = issue ? [issue] : [];
  if (!pipeline.length) gaps.push("pipeline_undeclared");
  else if (stalled) gaps.push("pipeline_incomplete");
  if (!nodes.some(n => n.kind === "delivery")) gaps.push("delivery_undeclared");
  else if (progress?.delivery !== "confirmed") gaps.push("delivery_unconfirmed");
  if (!pipeline.some(n => n.live)) gaps.push("live_undeclared");
  else if (progress?.live !== "confirmed") gaps.push("live_unconfirmed");
  detail.deliveryEvidence = {
    target, ...(issue && { reason: issue }), gaps,
    ...(receipt?.targetProof && { subjectDigest: receipt.targetProof.subjectDigest }),
    local: current ? receipt.evidence?.local ?? "unknown" : state.status === "running" || state.wait ? "pending" : "failed",
    pipeline: issue || !pipeline.length ? "unknown" : !stalled ? "confirmed"
      : failed ? "failed" : stop === "rolled_back" || stop === "review" ? stop : "pending",
    delivery: !issue && nodes.some(n => n.kind === "delivery") ? progress?.delivery ?? "unknown" : "unknown",
    live: !issue && pipeline.some(n => n.live) ? progress?.live ?? "unknown" : "unknown",
    ...(pipeline[0] && { environment: pipeline[0].environment }), ...(stalled && { firstBlocker: stalled.id }),
    hostActivity: projectTrace(readTrace(dir).events).deliveryActivity ?? [], artifacts: artifacts(dir, state),
  };
}
