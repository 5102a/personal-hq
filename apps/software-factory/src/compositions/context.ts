import fs from "node:fs";
import path from "node:path";
import { findStructuredFileById, loadFactoryConfig, parseStructuredFile } from "../config/loader.js";
import { currentVersion } from "../engine/inputs.js";
import { checkpointGuard } from "../delivery/checkpoints.js";
import { MaterialGap } from "../delivery/checkpoint-material.js";
import type { SoftwareFactoryKernel } from "../kernel/kernel.js";
import type { PipelineConfig, ProjectConfig, RiskLevel, WorkOrder } from "../types.js";
import { loadCatalog } from "./catalog.js";
import { compileFlow, flowDigest, selectFlowCheck, validateRequest } from "./compiler.js";
import { opaqueRef } from "./definition.js";
import { approvalGap, contractOf, type CompositionHost, type FlowApprovalBinding } from "./host.js";
import type { FlowProbe } from "./runtime.js";
import { probeSession, sessionIdFor } from "./session.js";
import { FlowError, type FlowNode, type FlowPlan, type FlowRequest, type FlowRun, type FlowScope } from "./types.js";
import { checkEvidenceValid, holdoutDigest, sourceRevision, workspaceCurrent } from "./workspace.js";

function fail(code: string, message: string): never {
  throw new FlowError(code, message);
}

export function factoryFor(kernel: SoftwareFactoryKernel, scope: FlowScope) {
  if (!opaqueRef(scope.factoryId) || !opaqueRef(scope.projectId) || !fs.existsSync(kernel.registry.registryPath)) {
    return fail("SCOPE_NOT_FOUND", "Select a registered factory and project.");
  }
  const entry = kernel.registry.getEntry(scope.factoryId);
  if (!entry) return fail("FACTORY_NOT_FOUND", "Factory not found.");
  const factory = kernel.factories.get(entry.id);
  if (!factory.valid) return fail("INVALID_FACTORY", "Check the registered factory configuration.");
  return factory;
}

export function registeredProject(kernel: SoftwareFactoryKernel, scope: FlowScope) {
  const factory = factoryFor(kernel, scope);
  try {
    const { config: project, summary } = kernel.projects.get(scope.projectId, factory.id);
    if (project.metadata.id !== scope.projectId) throw new Error();
    return { factory, project, projectPath: summary.projectPath };
  } catch {
    return fail("PROJECT_NOT_FOUND", "Project not found or invalid in this factory.");
  }
}

function earlier(...dates: Array<string | undefined>) {
  const values = dates.filter((v): v is string => v !== undefined);
  if (values.some(v => !Number.isFinite(Date.parse(v)))) return fail("INVALID_POLICY", "Invalid deadline.");
  return values.sort((a, b) => Date.parse(a) - Date.parse(b))[0];
}

function readContext(kernel: SoftwareFactoryKernel, request: FlowRequest, host: CompositionHost) {
  const { factory, project, projectPath } = registeredProject(kernel, request);
  validateRequest(request, project);
  const registered = parseStructuredFile(projectPath) as ProjectConfig;
  const config = loadFactoryConfig(factory.configPath, { homeDir: kernel.homeDir });
  const repo = path.resolve(factory.rootDir, project.target.repo);
  const specId = request.specId;
  let order: WorkOrder | undefined;
  let specPath: string | undefined;
  let pipeline: PipelineConfig | undefined;
  if (specId !== undefined) {
    const file = findStructuredFileById(factory.specsDir, specId);
    if (!file || !fs.lstatSync(file).isFile()) return fail("SPEC_NOT_FOUND", "Work order not found.");
    specPath = file;
    const resolved = kernel.factories.resolveSpec(factory.id, file);
    const { spec } = resolved;
    pipeline = resolved.pipeline;
    if (spec.metadata.id !== specId || spec.project !== request.projectId ||
        spec.metadata.requirementId !== request.requirementId ||
        path.resolve(path.dirname(file), spec.target.repo) !== repo ||
        (spec.target.baseBranch && spec.target.baseBranch !== project.target.baseBranch)) {
      return fail("BINDING_MISMATCH", "The work order must identify the same requirement, project and source.");
    }
    order = spec;
  }
  const defaults = project.defaults;
  const levels = [defaults?.riskLevel ?? "yellow", order?.metadata.riskLevel];
  const riskLevel: RiskLevel = levels.includes("red") ? "red" : levels.includes("yellow") ? "yellow" : "green";
  const deadlineAt = earlier(defaults?.limits?.deadlineAt, order?.limits?.deadlineAt);
  const approvalExpiresAt = earlier(defaults?.governance?.approvalExpiresAt, order?.governance?.approvalExpiresAt);
  const limits = [config.defaults, defaults?.limits, order?.limits];
  const minutes = Math.min(...limits.map(l => l?.maxTotalMinutes ?? Infinity));
  const stepTimeoutSec = Math.min(...limits.map(l => l?.stepTimeoutSec ?? Infinity));
  if (![minutes, stepTimeoutSec].every(v => Number.isFinite(v) && v > 0)) {
    return fail("INVALID_POLICY", "Invalid project or factory execution limits.");
  }
  const holdout = order?.gates.holdout?.some(h => h.type === "command")
    ? holdoutDigest(factory.rootDir, order.metadata.id) : undefined;
  const observers = host.observers?.(structuredClone(request)) ?? {};
  const capabilities = Object.fromEntries(Object.entries(observers).map(([key, o]) => [key, contractOf(o)]));
  const checkpoints = config.runtime.approvalMode === "three-gates" ? kernel.checkpoints : undefined;
  let cycleId: string | undefined;
  try { cycleId = checkpoints?.cycle(request); }
  catch (error) { if (!(error instanceof MaterialGap)) throw error; }
  const policyDigest = flowDigest({
    cycleId, approvalMode: config.runtime.approvalMode,
    projectId: project.metadata.id, target: project.target, scope: defaults?.scope, riskLevel, approvalExpiresAt,
    deadlineAt, minutes, stepTimeoutSec, required: project.requiredGates, review: defaults?.gates?.review,
    governance: defaults?.governance, order, mode: config.runtime.commitMode, transport: config.runtime.transportMode,
    session: request.goal === "develop" ? {
      pipeline, config: { ...config, runtime: { ...config.runtime, resources: undefined } }, specPath, holdout,
    } : undefined,
  });
  let revision: string | undefined;
  let current: boolean | undefined;
  const checkoutValid = (run: FlowRun) => current ??= workspaceCurrent(kernel.homeDir, run);
  const resolveSource = () => revision ??= sourceRevision(repo, project.target.baseBranch);
  return { factory, homeDir: kernel.homeDir, config, specPath, holdout, pipeline, pipelineId: pipeline?.metadata.id,
    checkpoints, cycleId, commitMode: config.runtime.commitMode, hasSessionHost: Boolean(host.session), resolveSource, checkoutValid, project, registered, repo, order, riskLevel, deadlineAt, stepTimeoutSec,
    approvalExpiresAt, maxActiveMs: minutes * 60_000, observers, capabilities, policyDigest };
}

export type FlowContext = ReturnType<typeof readContext>;

export function contextFor(kernel: SoftwareFactoryKernel, request: FlowRequest, host: CompositionHost): FlowContext {
  try {
    return readContext(kernel, request, host);
  } catch (error) {
    if (error instanceof FlowError) throw error;
    return fail("INVALID_POLICY", "Check the project, work order and trusted host bindings.");
  }
}

function inputsOf(project: ProjectConfig, nodes: FlowNode[]) {
  return Object.fromEntries(nodes.flatMap(node => node.inputs ?? []).map(id => {
    const input = project.externalInputs?.[id];
    return [id, flowDigest([currentVersion(input), input?.owner, input?.expiresAt])];
  }));
}

function checkPolicy(ctx: FlowContext, plan: FlowPlan) {
  for (const node of plan.nodes) {
    if (node.op !== "check") continue;
    // Repository-native checks are additive constraints, never an implicit grant to run new commands.
    const trusted = selectFlowCheck(ctx.registered, node);
    if (flowDigest(trusted) !== plan.checkDigests?.[node.nodePath]) {
      fail("UNTRUSTED_CHECK", "Register a matching project check before starting this flow.");
    }
  }
  if (ctx.order && plan.request.goal !== "inspect" && plan.nodes.some(n => n.op === "check")) {
    for (const layer of ["deterministic", "holdout"] as const) {
      for (const check of ctx.order.gates[layer] ?? []) {
        if (!plan.nodes.some(n => n.layer === layer && n.check === check.name &&
            plan.checkDigests?.[n.nodePath] === flowDigest(check))) {
          fail("MISSING_GATE", "The work order requires an additional registered check.");
        }
      }
    }
  }
}

export function previewPlan(ctx: FlowContext, request: FlowRequest): FlowPlan {
  const { project, capabilities, policyDigest, factory, riskLevel, deadlineAt } = ctx;
  const catalog = loadCatalog(factory.rootDir, request.projectId, project);
  const compiled = compileFlow({ request, project, capabilities, policyDigest, catalog });
  const { planDigest: _digest, ...plan } = compiled;
  checkPolicy(ctx, compiled);
  const session = plan.nodes.find(node => node.op === "session.v1");
  if (session) {
    if (!ctx.order || !ctx.pipelineId || session.pipeline !== ctx.pipelineId || ctx.commitMode !== "verify-only" ||
        ctx.order.metadata.riskLevel !== ctx.riskLevel) {
      fail("SESSION_POLICY", "Bind a matching pipeline and work order with verify-only and the full project risk level.");
    }
    if (!ctx.hasSessionHost) plan.gaps.push({
      code: "SESSION_HOST_MISSING", owner: "maintainer", nodePath: session.nodePath,
      nextAction: "Bind the trusted local session host. Its grant cannot replace an approval.",
    });
  }
  if (session || plan.nodes.some(node => node.op === "check")) {
    plan.sourceRevision = ctx.resolveSource();
    if (!plan.sourceRevision) fail("SOURCE_NOT_FOUND", "Resolve the configured local Git base before verifying it.");
    plan.candidateDigest = flowDigest([fs.realpathSync(ctx.repo), plan.sourceRevision]);
  }
  for (const node of plan.nodes.filter(n => n.layer === "holdout")) {
    const check = selectFlowCheck(ctx.registered, node);
    if ("type" in check && check.type === "command") plan.holdoutDigest = ctx.holdout;
    if (!ctx.holdout || !("type" in check) || check.type !== "command") {
      plan.gaps.push({ nodePath: node.nodePath, code: "VERIFIER_ENVIRONMENT", owner: "project",
        nextAction: "Bind a work order and a supported private command verifier before previewing again." });
    }
  }
  plan.riskLevel = riskLevel;
  if (ctx.cycleId) plan.cycleId = ctx.cycleId;
  if (ctx.checkpoints && !ctx.cycleId) plan.gaps.push({
    code: "CHECKPOINT_HOST_MISSING", owner: "maintainer", nextAction: "Bind the local checkpoint reader and preview again.",
  });
  plan.deadlineAt = deadlineAt;
  plan.inputDigests = inputsOf(project, plan.nodes);
  if (riskLevel === "red") plan.gaps.push({ code: "RED_GATE", owner: "maintainer", nextAction: "This scope is blocked." });
  if (ctx.checkpoints && session) plan.gaps.push({
    code: "DEVELOPMENT_CHECKPOINT", owner: "approver", nodePath: session.nodePath,
    nextAction: "Include the child session in the requirement's development checkpoint.",
  });
  if (!ctx.checkpoints && riskLevel === "yellow") plan.gaps.push({
    code: "APPROVAL_REQUIRED", owner: "approver", nextAction: "Bind a fresh approval to the started run.",
  });
  return { ...plan, planDigest: flowDigest(plan) };
}

function blocked(code: string, nextAction: string, owner = "project", failed = false): FlowProbe {
  return { inputDigest: code, gap: { status: failed ? "failed" : "waiting_input", issue: { code, owner, nextAction } } };
}

export function probeLeaf(ctx: FlowContext, run: FlowRun, node: FlowNode, host: CompositionHost): FlowProbe {
  const { plan, factoryId, projectId, rootRunId } = run;
  const { project, riskLevel, approvalExpiresAt } = ctx;
  if (!ctx.factory.enabled || plan.policyDigest !== ctx.policyDigest || riskLevel === "red") {
    return blocked("POLICY_CHANGED", "Review the current policy and preview a new plan.", "maintainer", true);
  }
  if (ctx.checkpoints) {
    const wait = (stage: "development" | "merge" | "release"): FlowProbe => {
      const row = ctx.checkpoints!.get({ ...plan.request, cycleId: plan.cycleId! }).current[stage];
      const pending = row?.status === "pending";
      const rejected = row?.status === "rejected";
      return { inputDigest: plan.planDigest, gap: {
        status: rejected ? "failed" : pending ? "waiting_approval" : "waiting_input",
        issue: { code: rejected ? "APPROVAL_REJECTED" : stage.toUpperCase() + "_CHECKPOINT",
          owner: pending ? "approver" : "host",
          nextAction: rejected ? "Review the rejection and replan." : pending ? "Review the requirement checkpoint." :
            "Refresh current evidence and the checkpoint through the trusted host." },
      } };
    };
    if (node.op === "session.v1" && !run.nodes.find(n => n.nodePath === node.nodePath)?.attempts.length) {
      try {
        const grant = ctx.checkpoints[checkpointGuard]({
          factoryId, projectId, requirementId: plan.request.requirementId, specId: plan.request.specId!,
          runId: sessionIdFor(run, node), specPath: ctx.specPath!, baseSha: plan.sourceRevision,
        });
        if (grant.cycleId !== plan.cycleId) return wait("development");
      } catch { return wait("development"); }
    }
    if (node.op === "observe" && (node.milestone === "merge" || node.milestone === "rollout" || node.milestone === "production")) {
      const observer = ctx.observers[node.capability!];
      if (observer && !ctx.checkpoints.confirmed(plan.request, plan.cycleId!, node.milestone, observer)) {
        return wait(node.milestone === "merge" ? "merge" : "release");
      }
    }
    if (node.op !== "session.v1") return probeOperation(ctx, run, node);
  }
  if (node.op === "session.v1") return probeSession(ctx, run, node, host.session);
  if (riskLevel !== "yellow" || node.op === "join") return probeOperation(ctx, run, node);
  const binding: FlowApprovalBinding = {
    factoryId, projectId, rootRunId, planDigest: plan.planDigest, action: plan.request.goal,
    inputDigest: flowDigest(inputsOf(project, plan.nodes)),
  };
  if (approvalExpiresAt && Date.parse(approvalExpiresAt) <= Date.now()) {
    return blocked("APPROVAL_EXPIRED", "Review the expired approval window and replan.", "approver", true);
  }
  const proof = host.approval?.({ ...binding });
  const gap = approvalGap(binding, proof);
  const result = gap ? { inputDigest: binding.inputDigest, gap } : probeOperation(ctx, run, node);
  if (proof && (!gap || gap.issue?.code === "APPROVAL_REJECTED")) {
    result.approval = { decision: proof.decision, evidenceRef: proof.evidenceRef };
  }
  return result;
}

function probeOperation(ctx: FlowContext, run: FlowRun, node: FlowNode): FlowProbe {
  const { plan } = run;
  const { project } = ctx;
  if (node.op === "observe") {
    const cap = node.capability!;
    const current = Object.hasOwn(ctx.capabilities, cap) && ctx.capabilities[cap];
    if (!current || !current.available) return blocked("CAPABILITY_MISSING", "Connect the trusted read-only host.");
    const { available: _, ...contract } = current;
    if (plan.bindingDigests?.[cap] !== flowDigest(contract)) {
      return blocked("BINDING_CHANGED", "Preview a new plan for the current readback target.", "project", true);
    }
    return { inputDigest: flowDigest(contract) };
  }
  if (node.op === "join") return { inputDigest: plan.planDigest };
  const check = selectFlowCheck(ctx.registered, node);
  if (plan.checkDigests?.[node.nodePath] !== flowDigest(check)) {
    return blocked("POLICY_CHANGED", "Review the current registered check and replan.", "project", true);
  }
  if (node.layer === "holdout") {
    if (plan.holdoutDigest !== ctx.holdout) return blocked("HOLDOUT_CHANGED", "Review the current verifier and replan.", "project", true);
    if (!ctx.holdout || !("type" in check) || check.type !== "command") {
      return blocked("VERIFIER_ENVIRONMENT", "Bind a supported private command verifier and replan.");
    }
  }
  const revision = ctx.resolveSource();
  if (!revision || plan.candidateDigest !== flowDigest([fs.realpathSync(ctx.repo), revision])) {
    return blocked("CANDIDATE_CHANGED", "Preview the new project baseline.", "project", true);
  }
  for (const id of node.inputs ?? []) {
    const external = project.externalInputs?.[id];
    if (!currentVersion(external)) return blocked("INPUT_MISSING", "Provide a current project input.",
      opaqueRef(external?.owner) ? external.owner : "project");
  }
  const previous = run.nodes.find(n => n.nodePath === node.nodePath)?.attempts.at(-1);
  if (previous?.status === "succeeded") {
    if (!ctx.checkoutValid(run)) return blocked("CANDIDATE_CHANGED", "The isolated checkout changed. Preview a new run.", "project", true);
    if (!checkEvidenceValid(ctx.factory.runsDir, run, node, previous)) {
      return blocked("INVALID_RECEIPT", "Restore the original receipt or replan.", "project", true);
    }
  }
  return {
    inputDigest: flowDigest([plan.candidateDigest, inputsOf(project, [node])]),
    resourceKey: "repository-" + flowDigest(fs.realpathSync(ctx.repo)),
  };
}
