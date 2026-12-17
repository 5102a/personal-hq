import fs from "node:fs";
import path from "node:path";
import { loadContextSnippets, toSanitizedSpecView } from "../adapters/prompts.js";
import { flowDigest, opaqueRef } from "../compositions/definition.js";
import { holdoutDigest, sourceRevision } from "../compositions/workspace.js";
import { loadFactoryConfig, resolveRoleDefinition } from "../config/loader.js";
import { loadRunState } from "../engine/gate.js";
import { resolveInputs } from "../engine/inputs.js";
import type { SoftwareFactoryKernel } from "../kernel/kernel.js";
import { validateDag } from "../parallel/dag.js";
import type { FactorySummary, ProjectConfig, RunReceipt } from "../types.js";
import { validDecisionExpiry } from "./approvals.js";
import { aggregateCandidate, candidateFiles, type CandidateFile } from "./candidate.js";
import { listCandidateWorkOrders } from "./decompose.js";
import type { CheckpointRecord, CheckpointScope } from "./checkpoint-store.js";
import { listRequirementMetadata } from "./requirements.js";
import { pinWorkflow } from "./workflows.js";

export type RequirementScope = Omit<CheckpointScope, "cycleId">;

interface Evidence {
  source: "readback";
  evidenceRef: string;
  expiresAt?: string;
}

interface CandidateProof extends Evidence {
  headSha: string;
  passed: boolean;
}

interface Applied extends Evidence {
  requestId: string;
  approvalEvidenceRef: string;
  executedAt: string;
}

/** Supplied by a trusted local reader, never by the work order, a notification or a client. */
export interface CheckpointSnapshot extends CheckpointScope {
  source: "readback";
  baseSha: string;
  /** Pin one execution per spec, including the child ID of every nested development session. */
  runs: Record<string, string>;
  prerequisites: Array<Evidence & { id: string; version: string; ready: boolean }>;
  /** Required to re-open an expired external decision when no action was applied. */
  unapplied?: Evidence & { stage: "merge" | "release"; requestId: string; status: "absent" };
  candidate?: Evidence & {
    headSha: string;
    baseSha: string;
    targetBranch: string;
    files: CandidateFile[];
    readyForRelease: boolean;
    ci: CandidateProof;
    review: CandidateProof & { authorId: string; reviewerId: string; unresolved: number };
    acceptance: Array<CandidateProof & { criterion: string }>;
  };
  merged?: Applied & {
    headSha: string;
    targetBranch: string;
    mergedSha: string;
  };
  release?: Evidence & {
    mergedSha: string;
    artifactDigest: string;
    releaseId: string;
    environment: string;
    rollout: number[];
    rollbackRef: string;
    checksPassed: boolean;
  };
  production?: Applied & {
    releaseId: string;
    artifactDigest: string;
    environment: string;
    percent: number;
    status: "live" | "rolled_back";
    runtimeEvidenceRef: string;
  };
}

export class MaterialGap extends Error {}
export function requireFact(condition: unknown, code: string): asserts condition {
  if (!condition) throw new MaterialGap(code);
}

const sha = (s: string) => typeof s === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s);
function verified(e?: Evidence & { synthetic?: boolean; mock?: boolean }): e is Evidence {
  return e?.source === "readback" && !e.mock && !e.synthetic && opaqueRef(e.evidenceRef) &&
    (e.expiresAt === undefined || validDecisionExpiry(e.expiresAt));
}

export function canRenew(snapshot: CheckpointSnapshot, row: CheckpointRecord, runsDir: string) {
  if (!row.decision) return true;
  if (row.stage === "development") {
    return Object.values(snapshot.runs).every(id => !fs.existsSync(path.join(runsDir, id)));
  }
  const proof = snapshot.unapplied;
  return !(row.stage === "release" ? snapshot.production : snapshot.merged) && verified(proof) &&
    proof.status === "absent" && proof.stage === row.stage && proof.requestId === row.requestId;
}

export function developmentMaterial(
  kernel: SoftwareFactoryKernel, factory: FactorySummary, project: ProjectConfig, snapshot: CheckpointSnapshot,
  approverId: string,
) {
  const { projectId, requirementId, runs, prerequisites, baseSha } = snapshot;
  const config = loadFactoryConfig(factory.configPath, { homeDir: kernel.homeDir });
  requireFact(factory.enabled && config.runtime.approvalMode === "three-gates" &&
    config.runtime.commitMode === "verify-only" && project.defaults?.riskLevel !== "red", "CHECKPOINT_POLICY");
  const requirement = listRequirementMetadata(factory.runsDir, factory.id, projectId)
    .find(row => row.requirementId === requirementId);
  requireFact(requirement?.acceptance.length && new Set(requirement.acceptance).size === requirement.acceptance.length,
    "REQUIREMENT_MISSING");
  const repo = fs.realpathSync(path.resolve(factory.rootDir, project.target.repo));
  const targetBranch = project.target.baseBranch;
  requireFact(targetBranch && sha(baseSha) && sourceRevision(repo, targetBranch) === baseSha, "BASE_CHANGED");
  const specs = kernel.factories.listSpecs(factory.id)
    .filter(s => s.projectId === projectId && s.requirementId === requirementId).sort((a, b) => a.id.localeCompare(b.id));
  const ids = specs.map(s => s.id);
  requireFact(!listCandidateWorkOrders(factory.runsDir, {
    factoryId: factory.id, projectId, requirementId, status: "pending_approval",
  }).length && ids.length && runs && typeof runs === "object" && !Array.isArray(runs) &&
    ids.length === new Set(ids).size && ids.length === Object.keys(runs).length &&
    new Set(Object.values(runs)).size === ids.length && ids.every(id => Object.hasOwn(runs, id) && opaqueRef(runs[id])) &&
    (!requirement.specIds || flowDigest([...requirement.specIds].sort()) === flowDigest([...ids].sort())), "SPEC_SET_CHANGED");
  requireFact(Array.isArray(prerequisites) && prerequisites.every(p => verified(p) && opaqueRef(p.id) &&
    opaqueRef(p.version) && p.ready === true) && new Set(prerequisites.map(p => p.id)).size === prerequisites.length,
    "PREREQUISITES_MISSING");
  const deadlines: string[] = [];
  const orders = specs.map(s => {
    const { spec, pipeline } = kernel.factories.resolveSpec(factory.id, s.specPath);
    const { versions, gaps } = resolveInputs(spec, project);
    const dependsOn = (spec.executionNodes ?? []).filter(n => n.kind === "work_order").map(n => n.specId);
    requireFact(fs.lstatSync(s.specPath).isFile() && spec.metadata.riskLevel !== "red" &&
      fs.realpathSync(path.resolve(path.dirname(s.specPath), spec.target.repo)) === repo &&
      spec.target.baseBranch === targetBranch && spec.gates.review?.enabled !== false &&
      spec.gates.review?.requireApprove !== false && (spec.gates.deterministic?.length || spec.gates.holdout?.length) &&
      !gaps.length && dependsOn.every(id => ids.includes(id)), "SPEC_NOT_READY");
    for (const [id, version] of Object.entries(versions)) {
      requireFact(prerequisites.some(p => p.id === id && p.version === version), "PREREQUISITES_MISSING");
    }
    for (const value of [spec.governance?.approvalExpiresAt, spec.limits?.deadlineAt]) if (value) deadlines.push(value);
    const roles = (["builder", "reviewer", "planner"] as const).map(stage => {
      const name = spec.pipeline?.roles?.[stage] ?? stage;
      return resolveRoleDefinition(config, name, spec.pipeline?.roleOverrides?.[name] ??
        spec.pipeline?.roleOverrides?.[stage], factory.rootDir, { pipelineEffort: spec.pipeline?.reasoningEffort });
    });
    requireFact(!roles[0]!.providers.some(id => roles[1]!.providers.includes(id)), "INDEPENDENT_REVIEW_REQUIRED");
    const workflow = pinWorkflow(factory.rootDir, factory.id, projectId, pipeline,
      { spec, targetRepo: repo, registeredRepo: project.target.repo });
    const verifier = spec.gates.holdout?.length ? holdoutDigest(factory.rootDir, s.id) : undefined;
    if (spec.gates.holdout?.some(c => c.type === "command")) requireFact(verifier, "VERIFIER_MISSING");
    const context = loadContextSnippets(repo, spec.intent.contextFiles);
    const specDigest = flowDigest([spec, pipeline, workflow, roles, verifier, context, versions]);
    return { ...toSanitizedSpecView(spec), specDigest, runId: runs[s.id]!, dependsOn, pipeline: s.pipelineId,
      holdoutCheckNames: (spec.gates.holdout ?? []).map(c => c.name), fileName: s.fileName };
  });
  requireFact(validateDag(orders.map(({ id, dependsOn }) => ({ id, dependsOn }))).valid, "INVALID_DEPENDENCIES");
  const expiresAt = deadlines.sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  const { resources: _, ...runtime } = config.runtime;
  const policy = flowDigest([{ ...config, runtime }, repo, approverId]);
  return {
    targetBranch, baseSha, title: requirement.title, acceptance: requirement.acceptance, orders, policy,
    prerequisites: [...prerequisites].sort((a, b) => a.id.localeCompare(b.id)), expiresAt,
  };
}

type Development = ReturnType<typeof developmentMaterial>;

export function localEvidence(
  factory: FactorySummary, snapshot: CheckpointSnapshot, development: Development, approval: CheckpointRecord,
) {
  const parts: CandidateFile[][] = [];
  const receipts = development.orders.map(order => {
    const dir = path.join(factory.runsDir, order.runId);
    const file = path.join(dir, "receipt.json");
    requireFact(fs.existsSync(file) && fs.lstatSync(dir).isDirectory() && fs.lstatSync(file).isFile(),
      "DEVELOPMENT_INCOMPLETE");
    let receipt: RunReceipt, state: ReturnType<typeof loadRunState>;
    try {
      receipt = JSON.parse(fs.readFileSync(file, "utf8"));
      state = loadRunState(dir);
      requireFact(Array.isArray(receipt?.checks) && Array.isArray(receipt.workspace?.changedFiles) &&
        Array.isArray(receipt.workspace.scopeViolations), "LOCAL_EVIDENCE_INVALID");
    } catch {
      throw new MaterialGap("LOCAL_EVIDENCE_INVALID");
    }
    const required = (["deterministic", "holdout"] as const).flatMap(layer =>
      (layer === "deterministic" ? order.deterministicCheckNames : order.holdoutCheckNames)
        .map(name => receipt.checks.find(c => c.layer === layer && c.name === name)));
    requireFact([state, receipt].every(r => r.factoryId === factory.id && r.projectId === snapshot.projectId &&
      r.requirementId === snapshot.requirementId && r.specId === order.id && r.runId === order.runId &&
      r.status === "passed" && r.checkpoint?.requestId === approval.requestId &&
      r.checkpoint.subjectDigest === approval.subjectDigest && r.checkpoint.cycleId === snapshot.cycleId) &&
      state.baseSha === snapshot.baseSha && !state.commitSha && !receipt.workspace.commitSha &&
      state.worktreePath === receipt.workspace.worktreePath && !receipt.workspace.scopeViolations.length &&
      receipt.evidence?.local === "passed" && receipt.review?.approved === true && required.length &&
      required.every(c => c?.passed === true) && receipt.checks.every(c => c.passed === true && !c.timedOut && c.exitCode === 0) &&
      flowDigest([state.lastReview, state.lastChecks, state.checkpoint]) ===
      flowDigest([receipt.review, receipt.checks, receipt.checkpoint]), "LOCAL_EVIDENCE_INVALID");
    let files: CandidateFile[];
    try {
      files = candidateFiles(state.worktreePath, receipt.workspace.changedFiles, development.baseSha);
    } catch {
      throw new MaterialGap("LOCAL_DIFF_CHANGED");
    }
    requireFact(flowDigest(files) === receipt.checkpoint?.candidateDigest, "LOCAL_DIFF_CHANGED");
    parts.push(files);
    return { specId: order.id, runId: order.runId, receiptDigest: flowDigest(receipt) };
  });
  try {
    return { files: aggregateCandidate(parts), receipts };
  } catch {
    throw new MaterialGap("LOCAL_DIFF_CONFLICT");
  }
}

export function mergeMaterial(snapshot: CheckpointSnapshot, development: Development, local: ReturnType<typeof localEvidence>) {
  const c = snapshot.candidate;
  requireFact(c && verified(c) && sha(c.headSha) && c.baseSha === development.baseSha &&
    c.headSha !== c.baseSha && c.targetBranch === development.targetBranch && c.readyForRelease === true,
    "CANDIDATE_NOT_READY");
  requireFact(local.files.length && Array.isArray(c.files) &&
    flowDigest([...c.files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) === flowDigest(local.files),
    "CANDIDATE_DIFF_MISMATCH");
  const checks = (e: CandidateProof) => verified(e) && e.headSha === c.headSha && e.passed === true;
  requireFact(checks(c.ci) && checks(c.review) && c.review.unresolved === 0 &&
    opaqueRef(c.review.authorId) && opaqueRef(c.review.reviewerId) && c.review.authorId !== c.review.reviewerId,
    "CI_OR_REVIEW_INCOMPLETE");
  requireFact(Array.isArray(c.acceptance) && c.acceptance.length === development.acceptance.length &&
    development.acceptance.every(criterion => c.acceptance.some(e => checks(e) && e.criterion === criterion)),
    "ACCEPTANCE_INCOMPLETE");
  return { ...c, ...local };
}

function afterApproval(proof: Applied, approval: CheckpointRecord, targetDigest: string) {
  const when = Date.parse(proof.executedAt);
  return approval.decision?.decision === "approved" && approval.decision.source === "human" &&
    approval.effect?.targetDigest === targetDigest &&
    (!approval.effect.evidenceExpiresAt || when < Date.parse(approval.effect.evidenceExpiresAt)) &&
    proof.requestId === approval.requestId && proof.approvalEvidenceRef === approval.decision.evidenceRef &&
    typeof proof.executedAt === "string" && /(?:Z|[+-]\d\d:\d\d)$/.test(proof.executedAt) &&
    when >= Date.parse(approval.decidedAt!) && when <= Date.now() && when < Date.parse(approval.decision.expiresAt);
}

export function mergedEvidence(snapshot: CheckpointSnapshot, approval: CheckpointRecord) {
  const { merged } = snapshot;
  requireFact(merged && verified(merged) && afterApproval(merged, approval, flowDigest([merged.headSha, merged.targetBranch])) &&
    (approval.status !== "completed" || approval.completionDigest === effectDigest(merged)) &&
    sha(merged.mergedSha), "MERGE_UNCONFIRMED");
  return merged;
}

// Refreshing a readback can renew its expiry without changing the already executed operation.
export function effectDigest(proof: Applied) {
  const { expiresAt: _, ...identity } = proof;
  return flowDigest(identity);
}

export function releaseMaterial(snapshot: CheckpointSnapshot, merged: NonNullable<CheckpointSnapshot["merged"]>,
  completed?: CheckpointRecord) {
  const { release } = snapshot;
  const historical = completed && liveEvidence(snapshot, completed);
  requireFact(release && (historical || verified(release)) && release.mergedSha === merged.mergedSha &&
    typeof release.artifactDigest === "string" && /^[0-9a-f]{64}$/.test(release.artifactDigest) &&
    opaqueRef(release.releaseId) && opaqueRef(release.environment) && opaqueRef(release.rollbackRef) &&
    release.checksPassed === true && Array.isArray(release.rollout) && release.rollout.length &&
    release.rollout.every((n, i) => Number.isFinite(n) && n > (release.rollout[i - 1] ?? 0) && n <= 100),
    "RELEASE_NOT_READY");
  return { merged: { ...merged, expiresAt: undefined }, release };
}

export function isRollback(snapshot: CheckpointSnapshot, row: CheckpointRecord) {
  const p = snapshot.production;
  return p?.status === "rolled_back" && verified(p) && p.requestId === row.requestId &&
    p.approvalEvidenceRef === row.decision?.evidenceRef && p.releaseId === snapshot.release?.releaseId &&
    p.environment === snapshot.release.environment && p.artifactDigest === snapshot.release.artifactDigest &&
    Number.isFinite(Date.parse(p.executedAt)) && Date.parse(p.executedAt) <= Date.now() &&
    Date.parse(p.executedAt) >= Date.parse(row.decidedAt!);
}

export function effectBinding(data: ReturnType<typeof mergeMaterial | typeof releaseMaterial>) {
  const merge = "files" in data;
  const targetDigest = merge ? flowDigest([data.headSha, data.targetBranch]) :
    flowDigest([data.release.releaseId, data.release.artifactDigest, data.release.environment, data.release.rollout.at(-1)]);
  const receipts = merge ? [data, data.review, data.ci, ...data.acceptance] : [data.release];
  const evidenceExpiresAt = receipts.flatMap(r => r.expiresAt ? [r.expiresAt] : [])
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  return { targetDigest, ...(evidenceExpiresAt && { evidenceExpiresAt }) };
}

export function liveEvidence(snapshot: CheckpointSnapshot, approval: CheckpointRecord) {
  const { production: live, release } = snapshot;
  return Boolean(live && release && verified(live) && afterApproval(live, approval,
    flowDigest([live.releaseId, live.artifactDigest, live.environment, live.percent])) &&
    live.status === "live" && live.releaseId === release.releaseId && live.environment === release.environment &&
    live.artifactDigest === release.artifactDigest && live.percent === release.rollout.at(-1) &&
    opaqueRef(live.runtimeEvidenceRef));
}
