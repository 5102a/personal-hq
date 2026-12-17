import fs from "node:fs";
import path from "node:path";
import type { WorkflowDefinition } from "../delivery/workflows.js";
import type { SoftwareFactoryKernel } from "../kernel/kernel.js";
import { discover } from "../onboarding/discover.js";
import { validId } from "../onboarding/model.js";
import { digest } from "../state/actions.js";
import type { ProjectConfig } from "../types.js";
import { diffDefinitions } from "./catalog.js";
import { validateRequest } from "./compiler.js";
import { registeredProject } from "./context.js";
import { flowDigest, shape, type FlowCatalogItem } from "./definition.js";
import { FlowError, type FlowPlan, type FlowRequest } from "./types.js";

export type FlowRecommendationRequest = Omit<FlowRequest, "ref"> & { workflowVersion?: string };

export interface FlowRecommendation {
  ref: string;
  digest: string;
  planDigest?: string;
  resolvedDefinitions: Record<string, string>;
  status: "candidate" | "blocked" | "retired";
  reviewRequired: true;
  trainingEligible: false;
  workflowVersion?: string;
  workflowActive: boolean;
  /** Only the saved workflow has been replayed. A composition still needs its own independent review. */
  replay: "matched" | "mismatch" | "unverified";
  replayCases: number;
  historySources: number;
  sopSources: number;
  matchedSteps: number;
  totalSteps: number;
  nodeCount: number;
  reasons: string[];
  gaps: string[];
  impact?: ReturnType<typeof diffDefinitions>;
  workflowChanges?: { added: number; removed: number; changed: number; replayChanged: number; sourcesChanged: boolean; pipelineChanged: boolean };
}

function workflowEvidence(
  kernel: SoftwareFactoryKernel, input: FlowRecommendationRequest, repo: string, project: ProjectConfig,
) {
  const { projectId, factoryId, workflowVersion, requirementId } = input;
  const revisions = kernel.workflows.list(projectId, factoryId);
  const active = revisions.find(w => w.active);
  const workflow = workflowVersion === undefined ? active : revisions.find(w => w.version === workflowVersion);
  if (workflowVersion !== undefined && !workflow) throw new FlowError("WORKFLOW_NOT_FOUND", "Unknown workflow in this project.");
  const gaps: string[] = [];
  const reasons: string[] = [];
  const detail: Pick<FlowRecommendation, "workflowVersion" | "workflowActive" | "replay" | "replayCases" |
    "historySources" | "sopSources" | "totalSteps" | "workflowChanges"> = {
    workflowVersion: workflow?.version, workflowActive: workflow?.active ?? false, replay: "unverified",
    replayCases: 0, historySources: 0, sopSources: 0, totalSteps: 0,
  };
  if (!workflow) {
    gaps.push("WORKFLOW_NOT_BOUND");
    return { workflow, detail, gaps, reasons };
  }
  if (workflow.factoryId !== factoryId || workflow.projectId !== projectId ||
      digest(fs.realpathSync(repo)) !== workflow.repositoryDigest) {
    throw new FlowError("WORKFLOW_SCOPE_MISMATCH", "Workflow scope or project repository changed.");
  }
  if (workflow.pipelineId) {
    const pipeline = kernel.pipelines.get(workflow.pipelineId, factoryId).config;
    if (digest(pipeline) !== workflow.pipelineDigest) gaps.push("WORKFLOW_PIPELINE_CHANGED");
  }
  if (!workflow.active) gaps.push("WORKFLOW_INACTIVE");
  if (workflow.gaps.length) gaps.push("WORKFLOW_HAS_GAPS");
  detail.historySources = workflow.sources.filter(s => s.type === "history").length;
  detail.sopSources = workflow.sources.filter(s => s.type === "sop").length;
  detail.totalSteps = workflow.nodes.length;
  if (detail.sopSources) reasons.push("SOP_MAPPING");
  else gaps.push("SOP_MISSING");
  // V1 stores normalized historical sources but no raw discovery traces or proof of provenance.
  if (detail.historySources) reasons.push("HISTORY_SUMMARY_ONLY");
  if (detail.historySources || workflow.sources.some(s => s.type === "sop" && s.location.startsWith("sop:"))) {
    gaps.push("SOURCE_SNAPSHOT_ONLY");
  } else if (discover({ repo, requiredGates: project.requiredGates }).sourceDigest !== workflow.sourceDigest) {
    gaps.push("WORKFLOW_SOURCES_CHANGED");
  }
  const { cases, status } = workflow.replay;
  const ids = new Set(cases.map(c => c.requirementId));
  const synthetic = [...ids].some(id => /(?:^|[-_.:])(?:synthetic|fixture|mock)(?:$|[-_.:])/i.test(id));
  const distinct = cases.length > 0 && ids.size === cases.length && !ids.has(requirementId) &&
    cases.length === workflow.replayInputs.length && cases.every((c, index) => {
      const fingerprint = workflow.replayInputs[index]!;
      return c.requirementId === fingerprint.requirementId && /^[a-f0-9]{64}$/.test(fingerprint.digest);
    });
  if (synthetic) gaps.push("SYNTHETIC_REPLAY");
  if (ids.has(requirementId)) gaps.push("REPLAY_OVERLAP");
  if (distinct && !synthetic) {
    detail.replayCases = cases.length;
    if (status === "mismatch") detail.replay = "mismatch";
    else if (status === "matched" && !workflow.gaps.length && workflow.nodes.length &&
        cases.every(c => !c.issues.length && c.matched === workflow.nodes.length)) {
      detail.replay = "matched";
      reasons.push("WORKFLOW_REPLAY_ONLY");
    }
  }
  if (detail.replay !== "matched") gaps.push(detail.replay === "mismatch" ? "REPLAY_MISMATCH" : "REPLAY_UNVERIFIED");
  if (active && !workflow.active && active.repositoryDigest === workflow.repositoryDigest) {
    const diff = kernel.workflows.compare(projectId, active.version, workflow.version, factoryId);
    detail.workflowChanges = {
      added: diff.added.length, removed: diff.removed.length, changed: diff.changed.length,
      replayChanged: diff.replayChanged.length, sourcesChanged: diff.sourcesChanged, pipelineChanged: diff.pipelineChanged,
    };
  }
  return { workflow, detail, gaps, reasons };
}

// Count structural matches, never inferred approvals, historical successes or endpoint name similarity.
function coverage(plan: FlowPlan, workflow: WorkflowDefinition, project: ProjectConfig) {
  const bySource = new Map(workflow.sources.map(source => [source.ref, source]));
  const ancestors = new Map<string, Set<string>>();
  for (const leaf of plan.nodes) {
    ancestors.set(leaf.nodePath, new Set(leaf.needs.flatMap(id => [id, ...(ancestors.get(id) ?? [])])));
  }
  const matches = new Map<string, string[]>();
  for (const step of workflow.nodes) {
    if (step.confirm === "human" || step.binding === "unresolved" || step.kind === "action") continue;
    const required = step.sources.flatMap(ref => {
      const source = bySource.get(ref);
      if (source?.type !== "project") return [];
      const match = /^requiredGates\.(deterministic|holdout)#(\d+)$/.exec(source.location);
      if (!match) return [undefined];
      const layer = match[1] as "deterministic" | "holdout";
      const index = Number(match[2]);
      const check = project.requiredGates?.[layer]?.[index - 1];
      if (!check) return [undefined];
      const expected = layer === "holdout" ? "protected-" + index : validId(check.name) ? check.name : "required-" + index;
      return [source.step === expected ? { layer, check } : undefined];
    });
    const eligible = plan.nodes.filter(leaf => leaf.required && !leaf.condition &&
      step.requires.every(dep => matches.get(dep)?.every(id => ancestors.get(leaf.nodePath)?.has(id))));
    let paths: Array<string | undefined>;
    if (step.binding === "project-policy") {
      paths = required.map(gate => gate && eligible.find(n => n.op === "check" && n.layer === gate.layer &&
        n.check === gate.check.name && plan.checkDigests?.[n.nodePath] === flowDigest(gate.check))?.nodePath);
    } else if (step.binding === "local-check") {
      paths = step.checks.map(name => eligible.find(n => n.op === "check" && n.check === name)?.nodePath);
    } else {
      paths = [eligible.find(n => n.op === "observe" && n.capability === step.id && plan.bindingDigests?.[step.id])?.nodePath];
    }
    if (paths.length && paths.every((p): p is string => !!p)) matches.set(step.id, paths);
  }
  return matches.size;
}

function recommend(kernel: SoftwareFactoryKernel, input: FlowRecommendationRequest): FlowRecommendation[] {
  shape(input, "recommend", ["factoryId", "projectId", "requirementId", "goal", "specId", "inputs", "workflowVersion"]);
  const { workflowVersion, ...request } = input;
  if (workflowVersion !== undefined && (typeof workflowVersion !== "string" || !/^[a-f0-9]{64}$/.test(workflowVersion))) {
    throw new FlowError("INVALID_REQUEST", "Expected a pinned workflow version.");
  }
  const { factoryId, projectId } = request;
  const { factory, project } = registeredProject(kernel, { factoryId, projectId });
  validateRequest({ ...request, ref: "project/verify-only@1" }, project);
  const catalog = kernel.compositions.list({ factoryId, projectId });
  const evidence = workflowEvidence(kernel, input, path.resolve(factory.rootDir, project.target.repo), project);
  const versions = new Map<string, FlowCatalogItem>();
  const results: FlowRecommendation[] = [];
  for (const item of catalog.sort((a, b) => a.definition.revision - b.definition.revision)) {
    const { ref, digest } = item;
    const id = ref.split("@")[0]!;
    const previous = versions.get(id);
    versions.set(id, item);
    const gaps = [...evidence.gaps];
    const reasons = [...evidence.reasons];
    const row: FlowRecommendation = {
      ...evidence.detail, ref, digest, status: "blocked", reviewRequired: true, trainingEligible: false,
      nodeCount: 0, matchedSteps: 0, resolvedDefinitions: {}, reasons, gaps,
    };
    results.push(row);
    if (previous) {
      row.impact = diffDefinitions(previous, item);
      reasons.push("REVISION_REVIEW");
    }
    if (item.definition.expiresAt && Date.parse(item.definition.expiresAt) <= Date.now()) {
      row.status = "retired";
      gaps.push("DEFINITION_STALE");
      continue;
    }
    let plan: FlowPlan;
    try {
      plan = kernel.compositions.preview({ ...request, ref });
    } catch (error) {
      if (error instanceof FlowError && ["BINDING_MISMATCH", "SPEC_NOT_FOUND"].includes(error.code)) throw error;
      gaps.push(error instanceof FlowError && /^[A-Z_]+$/.test(error.code) ? error.code : "COMPILE_FAILED");
      continue;
    }
    if (plan.resolvedDefinitions[ref] !== digest) {
      gaps.push("REVISION_CONFLICT");
      continue;
    }
    reasons.push("COMPILED");
    row.planDigest = plan.planDigest;
    row.resolvedDefinitions = plan.resolvedDefinitions;
    row.nodeCount = plan.nodes.filter(n => n.required).length;
    if (evidence.workflow) {
      row.matchedSteps = coverage(plan, evidence.workflow, project);
      if (row.matchedSteps < row.totalSteps) gaps.push("PARTIAL_WORKFLOW_COVERAGE");
      if (row.matchedSteps) reasons.push("STRUCTURAL_MATCH");
    }
    for (const gap of plan.gaps) if (!gaps.includes(gap.code)) gaps.push(gap.code);
    if (!factory.enabled) gaps.push("FACTORY_DISABLED");
    if (plan.deadlineAt && Date.parse(plan.deadlineAt) <= Date.now()) gaps.push("DEADLINE_EXPIRED");
    if (!plan.nodes.some(n => n.required && n.op !== "join")) gaps.push("NO_APPLICABLE_STEPS");
    if (!plan.gaps.length && !gaps.some(code => [
      "FACTORY_DISABLED", "DEADLINE_EXPIRED", "NO_APPLICABLE_STEPS", "WORKFLOW_SOURCES_CHANGED", "WORKFLOW_PIPELINE_CHANGED",
    ].includes(code))) row.status = "candidate";
  }
  const order = { candidate: 0, blocked: 1, retired: 2 };
  return results.sort((a, b) => order[a.status] - order[b.status] ||
    Number(!!b.planDigest) - Number(!!a.planDigest) || b.matchedSteps - a.matchedSteps ||
    a.gaps.length - b.gaps.length || a.nodeCount - b.nodeCount || a.ref.localeCompare(b.ref));
}

export function recommendFlows(kernel: SoftwareFactoryKernel, input: FlowRecommendationRequest): FlowRecommendation[] {
  try {
    return recommend(kernel, input);
  } catch (error) {
    if (error instanceof FlowError) throw error;
    throw new FlowError("INVALID_REQUEST", "Check the project, workflow and recommendation request.");
  }
}
