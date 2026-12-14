import crypto from "node:crypto";
import { pinWorkflow } from "../delivery/workflows.js";
import { matchesWaitingReceipt, recordApprovalRequest, recordApprovalDecision } from "../delivery/approvals.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadContextSnippets, toSanitizedSpecView } from "../adapters/prompts.js";
import { createAdapter } from "../adapters/registry.js";
import type { AdapterRuntimeContext, AgentOutputChunk } from "../adapters/types.js";
import {
  loadFactoryConfig,
  resolveEffectiveReasoningEffort,
  resolveEffectiveWorkOrder,
  resolveRoleDefinition,
} from "../config/loader.js";
import { executeDecisionGate } from "../decision/engine.js";
import { claim, digest } from "../state/actions.js";
import { confirmExecutionNode, dependencyRuns, expiredBuildGrant, matchingResources, nodePolicyDigest, reserveResource } from "./execution-nodes.js";
import { resolveInputs } from "./inputs.js";
import { recallAdrs } from "../state/adr-store.js";
import {
  appendScopeLedger,
  hydrateContextBundle,
  recordRoleInvocation,
  updateScopeState,
} from "../state/scoped-store.js";
import {
  recordSideEffect,
  updateWorkspaceStatus,
  upsertWorkspaceRecord,
} from "../state/workspace-ledger.js";
import type {
  BuildOutcome,
  DecisionExecutionResult,
  ExecutionPlan,
  ExecutionTargetConfig,
  FactoryConfig,
  FactoryEventType,
  PipelineConfig,
  PipelineNodeKind,
  PipelineNodeState,
  PipelineNodeStatus,
  ProjectConfig,
  ReasoningEffort,
  ResolvedRoleTarget,
  ReviewOutcome,
  RunReceipt,
  RunState,
  RunWait,
  StageName,
  WorkOrder,
} from "../types.js";
import { hasVerifierCapabilities, runVerificationSuite } from "../verifier/verifier.js";
import {
  commitWorktree,
  createWorktree,
  getChangedFiles,
  getCommittedChangedFiles,
  getWorktreeDiff,
  inspectRepo,
  removeWorktree,
  resolveBase,
} from "../workspace/git-worktree.js";
import { loadRunState, saveRunState, writeJsonAtomic, writeRunReceipt } from "./gate.js";

export type PipelineEventCallback = (
  type: FactoryEventType,
  payload: Record<string, unknown>
) => void;

export interface RunWorkOrderOptions {
  specPath: string;
  configPath: string;
  homeDir?: string;
  factoryId?: string;
  projectsDir?: string;
  pipelinesDir?: string;
  runsDir?: string;
  approve?: boolean;
  dryRunPlanOnly?: boolean;
  reasoningEffort?: ReasoningEffort;
  runId?: string;
  onEvent?: PipelineEventCallback;
  signal?: AbortSignal;
}

export interface ResumeRunOptions {
  expectedReceiptDigest?: string;
  approvalExpiresAt?: string;
  approvalEvidenceRef?: string;
  approvalBasis?: string;
  approvalId?: string;
  runId: string;
  configPath: string;
  homeDir?: string;
  factoryId?: string;
  projectsDir?: string;
  pipelinesDir?: string;
  runsDir?: string;
  approve?: boolean;
  reasoningEffort?: ReasoningEffort;
  onEvent?: PipelineEventCallback;
  signal?: AbortSignal;
}

function generateRunId(specId: string): string {
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const rand = crypto.randomBytes(3).toString("hex");
  return `${specId}-${stamp}-${rand}`;
}

function resolveRunsDir(config: FactoryConfig, configDir: string): string {
  return path.isAbsolute(config.runtime.runsDir)
    ? config.runtime.runsDir
    : path.resolve(configDir, config.runtime.runsDir);
}

function resolveLedgerPath(config: FactoryConfig, configDir: string): string | undefined {
  if (!config.runtime.ledgerPath) return undefined;
  return path.isAbsolute(config.runtime.ledgerPath)
    ? config.runtime.ledgerPath
    : path.resolve(configDir, config.runtime.ledgerPath);
}

function resolveTargetRepo(spec: WorkOrder, specDir: string): string {
  return path.isAbsolute(spec.target.repo)
    ? spec.target.repo
    : path.resolve(specDir, spec.target.repo);
}

function formatTargetLabel(target: ResolvedRoleTarget, execCfg: ExecutionTargetConfig): string {
  const parts: string[] = [];
  if (execCfg.model) parts.push(`model=${execCfg.model}`);
  if (execCfg.reasoningEffort) parts.push(`effort=${execCfg.reasoningEffort}`);
  return parts.length > 0 ? `'${target.provider}' (${parts.join(", ")})` : `'${target.provider}'`;
}

async function runWithProviderFallback<T>(
  targets: ResolvedRoleTarget[],
  startIndex: number,
  config: FactoryConfig,
  configDir: string,
  stageCtx: { riskLevel: WorkOrder["metadata"]["riskLevel"]; stage: "plan" | "build" | "repair" | "review"; round?: number },
  fn: (
    target: ResolvedRoleTarget,
    execution: ExecutionTargetConfig,
    adapter: ReturnType<typeof createAdapter>
  ) => Promise<T>,
  onStart: (providerId: string) => void,
  onStatus?: (target: ResolvedRoleTarget, execution: ExecutionTargetConfig, text: string) => void
): Promise<{
  result: T;
  providerId: string;
  target: ResolvedRoleTarget;
  execution: ExecutionTargetConfig;
  index: number;
}> {
  let lastError: unknown;
  for (let i = startIndex; i < targets.length; i++) {
    const target = targets[i]!;
    const effectiveEffort = resolveEffectiveReasoningEffort({
      configured: target.reasoningEffort,
      riskLevel: stageCtx.riskLevel,
      stage: stageCtx.stage,
      round: stageCtx.round,
    });
    const execution: ExecutionTargetConfig = {
      ...(target.model ? { model: target.model } : {}),
      reasoningEffort: effectiveEffort,
    };
    const label = formatTargetLabel(target, execution);
    onStart(target.provider);
    onStatus?.(target, execution, `▶ Invoking ${label}...`);
    try {
      const adapter = createAdapter(target.provider, config, configDir);
      const result = await fn(target, execution, adapter);
      return { result, providerId: target.provider, target, execution, index: i };
    } catch (err) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      const next = targets[i + 1];
      const nextLabel = next
        ? formatTargetLabel(next, {
            ...(next.model ? { model: next.model } : {}),
            reasoningEffort: resolveEffectiveReasoningEffort({
              configured: next.reasoningEffort,
              riskLevel: stageCtx.riskLevel,
              stage: stageCtx.stage,
              round: stageCtx.round,
            }),
          })
        : null;
      onStatus?.(
        target,
        execution,
        nextLabel
          ? `⚠ ${label} failed (${msg.slice(0, 180)}); falling back to ${nextLabel}...`
          : `✖ ${label} failed (${msg.slice(0, 240)}).`
      );
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function createOutputForwarder(
  emit: (type: FactoryEventType, payload: Record<string, unknown>) => void,
  logsDir: string
): { push: (chunk: AgentOutputChunk) => void; flush: () => void } {
  const streamLogFile = path.join(logsDir, "agent-stream.log");
  let pendingKey = "";
  let pendingChunk: AgentOutputChunk | null = null;
  let timer: NodeJS.Timeout | null = null;

  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!pendingChunk) return;
    const chunk = pendingChunk;
    pendingChunk = null;
    pendingKey = "";
    const text = chunk.text.length > 16_000 ? chunk.text.slice(0, 16_000) + "\n… [truncated]" : chunk.text;
    emit("agent.output", {
      stage: chunk.stage,
      ...(chunk.role ? { role: chunk.role } : {}),
      providerId: chunk.providerId,
      ...(chunk.model ? { model: chunk.model } : {}),
      ...(chunk.reasoningEffort ? { reasoningEffort: chunk.reasoningEffort } : {}),
      stream: chunk.stream ?? "text",
      text,
      ...(chunk.final ? { final: true } : {}),
    });
    try {
      fs.appendFileSync(
        streamLogFile,
        `[${new Date().toISOString()}] [${chunk.stage}/${chunk.providerId}/${chunk.stream ?? "text"}] ${text}${text.endsWith("\n") ? "" : "\n"}`,
        "utf8"
      );
    } catch {
      // Never fail pipeline on stream log write
    }
  };

  const push = (chunk: AgentOutputChunk) => {
    if (!chunk.text) return;
    const key = `${chunk.stage}|${chunk.role ?? ""}|${chunk.providerId}|${chunk.stream ?? "text"}`;
    if (chunk.stream === "status" || chunk.final) {
      flush();
      pendingChunk = { ...chunk };
      pendingKey = key;
      flush();
      return;
    }
    if (pendingChunk && pendingKey === key) {
      pendingChunk.text += chunk.text;
    } else {
      flush();
      pendingChunk = { ...chunk };
      pendingKey = key;
    }
    if (pendingChunk.text.length >= 256 || pendingChunk.text.includes("\n")) {
      flush();
    } else if (!timer) {
      timer = setTimeout(flush, 150);
    }
  };

  return { push, flush };
}

function inferHomeDir(configDir: string, explicitHomeDir?: string): string {
  if (explicitHomeDir) return path.resolve(explicitHomeDir);
  const parent = path.dirname(configDir);
  if (path.basename(parent).toLowerCase() === "factories") {
    return path.dirname(parent);
  }
  return configDir;
}

function upsertNodeState(
  state: RunState,
  patch: {
    nodeId: string;
    stage: StageName;
    kind: PipelineNodeKind;
    roleId?: string;
    status: PipelineNodeStatus;
    assignedProvider?: string;
    assignedModel?: string;
    assignedEffort?: ExecutionTargetConfig["reasoningEffort"];
    worktreeId?: string;
    decisionResult?: DecisionExecutionResult;
    error?: string;
    attempt?: PipelineNodeState["attempts"][number];
  }
): PipelineNodeState {
  if (!state.nodes) state.nodes = [];
  const now = new Date().toISOString();
  let node = state.nodes.find((n) => n.nodeId === patch.nodeId);
  if (!node) {
    node = {
      nodeId: patch.nodeId,
      stage: patch.stage,
      kind: patch.kind,
      roleId: patch.roleId,
      status: patch.status,
      attempts: [],
      ...(patch.kind === "agent" ? { invocationCount: 0 } : {}),
      startedAt: now,
    };
    state.nodes.push(node);
  }
  node.status = patch.status;
  if (patch.roleId) node.roleId = patch.roleId;
  if (patch.assignedProvider) node.assignedProvider = patch.assignedProvider;
  if (patch.assignedModel) node.assignedModel = patch.assignedModel;
  if (patch.assignedEffort) node.assignedEffort = patch.assignedEffort;
  if (patch.worktreeId) node.worktreeId = patch.worktreeId;
  if (patch.decisionResult) node.decisionResult = patch.decisionResult;
  if (patch.error !== undefined) node.error = patch.error;
  if (patch.attempt) node.attempts.push(patch.attempt);
  if (
    patch.status === "passed" ||
    patch.status === "degraded_passed" ||
    patch.status === "failed" ||
    patch.status === "skipped"
  ) {
    node.finishedAt = now;
  }
  return node;
}

function writeRoleAttemptArtifacts(
  runDir: string,
  roleId: string,
  attemptNum: number,
  data: {
    contextBundle?: unknown;
    result?: unknown;
    sideEffects?: unknown;
  }
): string {
  const dir = path.join(runDir, "roles", roleId, `attempt-${attemptNum}`);
  fs.mkdirSync(dir, { recursive: true });
  if (data.contextBundle !== undefined) {
    writeJsonAtomic(path.join(dir, "context-bundle.json"), data.contextBundle);
  }
  if (data.result !== undefined) {
    writeJsonAtomic(path.join(dir, "result.json"), data.result);
  }
  if (data.sideEffects !== undefined) {
    writeJsonAtomic(path.join(dir, "side-effects.json"), data.sideEffects);
  }
  return dir;
}

function effectiveRoles(state: RunState, spec: WorkOrder, config: FactoryConfig) {
  const resolve = (stage: "planner" | "builder" | "reviewer") => {
    const role = spec.pipeline?.roles?.[stage] ?? stage;
    return resolveRoleDefinition(
      config, role, spec.pipeline?.roleOverrides?.[role] ?? spec.pipeline?.roleOverrides?.[stage],
      path.dirname(state.configPath),
      { pipelineEffort: spec.pipeline?.reasoningEffort, runtimeEffortOverride: state.reasoningEffortOverride }
    );
  };
  return { plannerDef: resolve("planner"), builderDef: resolve("builder"), reviewerDef: resolve("reviewer") };
}

function runSnapshot(state: RunState, spec: WorkOrder, config: FactoryConfig, pipeline?: PipelineConfig) {
  // Host inventory can change while a run waits. Role and policy changes still invalidate the plan.
  const { resources, ...runtime } = config.runtime;
  return digest({
    spec, config: { ...config, runtime }, pipeline, workflowVersion: state.workflowVersion, runId: state.runId, factory: state.factoryId, specPath: state.specPath,
    repo: fs.realpathSync(state.targetRepo), baseBranch: state.baseBranch, baseSha: state.baseSha,
    branch: state.worktreeBranch, path: state.worktreePath, plan: state.plan,
    roles: effectiveRoles(state, spec, config),
    context: loadContextSnippets(state.targetRepo, spec.intent.contextFiles),
  });
}

export function checkDependencies(
  runDir: string, state: RunState, config: FactoryConfig, projectsDir?: string, pipelinesDir?: string
) {
  return dependencyRuns(runDir, state, upstream => {
    try {
      const { spec, project, pipeline } = resolveEffectiveWorkOrder(upstream.specPath, config, { projectsDir, pipelinesDir });
      const { versions, gaps } = resolveInputs(spec, project);
      const receipt = JSON.parse(fs.readFileSync(path.join(path.dirname(runDir), upstream.runId, "receipt.json"), "utf8"));
      return receipt.runId === upstream.runId && receipt.status === "passed" &&
        !gaps.length && digest(versions) === digest(upstream.inputVersions) &&
        runSnapshot(upstream, spec, config, pipeline) === upstream.inputDigest;
    } catch {
      return false;
    }
  });
}

function assertTimeLimits(spec: WorkOrder, approved: boolean) {
  if (spec.limits?.deadlineAt && Date.now() >= Date.parse(spec.limits.deadlineAt)) {
    throw new Error("Work order deadline expired");
  }
  if (approved && spec.governance?.approvalExpiresAt && Date.now() >= Date.parse(spec.governance.approvalExpiresAt)) {
    throw new Error("Approval expired");
  }
}

export function checkRunId(id: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id)) throw new Error("Invalid run id");
}

async function executePipeline(
  state: RunState,
  spec: WorkOrder,
  config: FactoryConfig,
  configDir: string,
  runDir: string,
  dryRunPlanOnly = false,
  onEvent?: PipelineEventCallback,
  signal?: AbortSignal,
  runtimeMeta?: {
    homeDir?: string;
    project?: ProjectConfig;
    pipeline?: PipelineConfig;
    projectsDir: string;
    pipelinesDir: string;
    verifierReady?: boolean;
  }
): Promise<RunReceipt> {
  const effectiveHomeDir = inferHomeDir(configDir, runtimeMeta?.homeDir);
  const factoryId = state.factoryId ?? path.basename(configDir);
  const scopeCtx = {
    homeDir: effectiveHomeDir,
    factoryRoot: configDir,
    factoryId,
    projectRepo: state.targetRepo,
    integrationMode: runtimeMeta?.project?.metadata.integrationMode,
  };
  const workspaceId = state.workspaceId ?? `ws-${state.runId}`;
  state.workspaceId = workspaceId;
  if (!state.nodes) state.nodes = [];
  if (!state.decisions) state.decisions = [];
  let roleAttemptCounter = state.nodes.reduce((max, node) =>
    Math.max(max, ...node.attempts.map(a => a.attempt)), 0);
  const trackInvocation = (nodeId: string) => (providerId: string) => {
    const node = state.nodes!.find(n => n.nodeId === nodeId)!;
    node.assignedProvider = providerId;
    node.invocationCount = (node.invocationCount ?? 0) + 1;
    saveRunState(runDir, state);
  };

  const emit = (type: FactoryEventType, payload: Record<string, unknown> = {}) => {
    try {
      onEvent?.(type, payload);
    } catch {
      // Never allow observer errors to break pipeline execution
    }
  };
  const resource = spec.executionNodes?.find(n => n.kind === "resource");
  let lease: ReturnType<typeof reserveResource>;
  const assertFresh = (inputDigest: string, versions: Record<string, string>) => {
    const freshConfig = loadFactoryConfig(state.configPath, { homeDir: runtimeMeta?.homeDir });
    const fresh = resolveEffectiveWorkOrder(state.specPath, freshConfig, {
      projectsDir: runtimeMeta?.projectsDir, pipelinesDir: runtimeMeta?.pipelinesDir,
    });
    const latest = resolveInputs(fresh.spec, fresh.project);
    checkDependencies(runDir, state, freshConfig, runtimeMeta?.projectsDir, runtimeMeta?.pipelinesDir);
    if (resource && !matchingResources(freshConfig, resource.capabilities).includes(state.resourceId!)) {
      throw new Error("Assigned resource is no longer available");
    }
    if (runSnapshot(state, fresh.spec, freshConfig, fresh.pipeline) !== inputDigest ||
        latest.gaps.length || digest(versions) !== digest(latest.versions)) {
      throw new Error("Inputs changed during execution. Review stale evidence before retrying.");
    }
  };
  const maxMinutes = spec.limits?.maxTotalMinutes ?? config.defaults.maxTotalMinutes;
  const checkExecution = () => {
    if (signal?.aborted) {
      const err = new Error("Session cancelled by operator");
      err.name = "AbortError";
      throw err;
    }
    assertTimeLimits(spec, state.approved || Boolean(state.operatorActions?.includes("approve")));
    const elapsed = Date.now() - Date.parse(state.startedAt) - (state.waitingMs ?? 0);
    if (!Number.isFinite(elapsed) || elapsed >= maxMinutes * 60_000) {
      throw new Error(`Exceeded maxTotalMinutes budget (${maxMinutes}m)`);
    }
  };
  const logsDir = path.join(runDir, "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const outputForwarder = createOutputForwarder(emit, logsDir);

  const holdoutBaseDir = path.resolve(configDir, "holdout");
  const ledgerPath = resolveLedgerPath(config, configDir);
  const gitCtx = {
    silentExecMode: config.runtime.silentExecMode,
    pythonwPath: config.runtime.pythonwPath,
  };

  const maxRepairRounds = spec.limits?.maxRepairRounds ?? config.defaults.maxRepairRounds;
  const escalateAfterSameCause =
    spec.limits?.escalateAfterSameCause ?? config.defaults.escalateAfterSameCause;
  const stepTimeoutSec = spec.limits?.stepTimeoutSec ?? config.defaults.stepTimeoutSec;

  const pause = (reason: RunWait["reason"], gaps: RunWait["gaps"] = [], nodeId?: string) => {
    checkExecution();
    state.status = gaps.length ? "waiting_inputs" : "paused_for_approval";
    state.approved = false;
    state.wait = { reason, nodeId, gaps, since: new Date().toISOString() };
    if (state.status === "paused_for_approval" &&
        (state.executionNodes?.length || reason === "decision_gate_escalation" || state.approvalHistory?.length)) {
      state.wait.approvalId = crypto.randomUUID();
    }
    state.inputDigest = runSnapshot(state, spec, config, runtimeMeta?.pipeline);
    state.inputVersions = resolveInputs(spec, runtimeMeta?.project).versions;
    const receipt = writeRunReceipt(runDir, state, spec, [], [], ledgerPath);
    if (state.status === "paused_for_approval") recordApprovalRequest(state, receipt, spec);
    saveRunState(runDir, state);
    emit("session.paused", { reason, nodeId, approvalId: state.wait.approvalId, nextStage: state.currentStage, gaps });
    return receipt;
  };

  const plannerRole = spec.pipeline?.roles?.planner ?? "planner";
  const builderRole = spec.pipeline?.roles?.builder ?? "builder";
  const reviewerRole = spec.pipeline?.roles?.reviewer ?? "reviewer";

  const { plannerDef, builderDef, reviewerDef } = effectiveRoles(state, spec, config);

  const plannerTargets = plannerDef.targets;
  const builderTargets = builderDef.targets;
  const reviewerTargets = reviewerDef.targets;

  const specView = toSanitizedSpecView(spec);
  let changedFiles: string[] = [];
  let scopeViolations: string[] = [];

  try {
    // Stage 1: INTAKE
    if (state.currentStage === "intake") {
      checkExecution();
      upsertNodeState(state, { nodeId: "intake", stage: "intake", kind: "shell", status: "running" });
      emit("stage.changed", { stage: "intake", status: state.status });
      const inspection = await inspectRepo(state.targetRepo, gitCtx);
      if (!inspection.isGitRepo) {
        throw new Error(`Target repo is not a git repository: ${state.targetRepo}`);
      }
      if (!state.baseBranch) {
        state.baseBranch = spec.target.baseBranch ?? inspection.currentBranch;
      }
      if (inspection.isDirty) {
        state.warnings.push(
          `Target repo '${state.targetRepo}' has uncommitted changes; worktree is branched cleanly from HEAD/baseBranch '${state.baseBranch}'.`
        );
      }

      // Red Gate: physical hard-block BEFORE planning/building side effects
      if (spec.metadata.riskLevel === "red") {
        upsertNodeState(state, { nodeId: "intake", stage: "intake", kind: "shell", status: "failed", error: "blocked_red_gate" });
        state.status = "blocked_red_gate";
        state.currentStage = "gate";
        saveRunState(runDir, state);
        const receipt = writeRunReceipt(runDir, state, spec, [], [], ledgerPath);
        emit("session.failed", { status: state.status, reason: "blocked_red_gate" });
        return receipt;
      }
      upsertNodeState(state, { nodeId: "intake", stage: "intake", kind: "shell", status: "passed" });

      state.baseSha = await resolveBase(state.targetRepo, state.baseBranch, gitCtx);
      // Optional Fast DecisionGate at intake (stateless semantic routing / triage without launching any heavy Agent)
      const intakeGate =
        runtimeMeta?.pipeline?.decisionGates?.intake ?? config.decisionGates?.intake;
      if (intakeGate && config.decisionUnits && Object.keys(config.decisionUnits).length > 0) {
        upsertNodeState(state, { nodeId: "decision:intake", stage: "intake", kind: "decision", status: "running" });
        const recalledAdrs = recallAdrs(
          {
            homeDir: effectiveHomeDir,
            factoryRoot: configDir,
            factoryId,
            projectId: state.projectId,
            projectRepo: state.targetRepo,
            nativePreferred: runtimeMeta?.project?.metadata.integrationMode === "factory-native",
          },
          {
            scopes: intakeGate.adrScopes,
            pipelineId: state.pipelineId,
            tags: intakeGate.adrTags,
            queryText: `${spec.metadata.title} ${spec.intent.goal}`,
            limit: 10,
          }
        );
        const decisionRes = await executeDecisionGate({
          gate: { ...intakeGate, id: intakeGate.id ?? "intake" },
          units: config.decisionUnits,
          state: `WorkOrder: ${spec.metadata.title}\nRisk: ${spec.metadata.riskLevel}\nGoal: ${spec.intent.goal}\nRequirements:\n- ${spec.intent.requirements.join("\n- ")}`,
          adrs: recalledAdrs,
        });
        state.decisions!.push(decisionRes);
        const decFile = path.join(runDir, "decisions", `intake-${state.decisions!.length}.json`);
        writeJsonAtomic(decFile, decisionRes);
        recordSideEffect(configDir, runDir, {
          factoryId,
          projectId: state.projectId,
          pipelineId: state.pipelineId,
          runId: state.runId,
          nodeId: "decision:intake",
          kind: "decision_audit",
          path: decFile,
          summary: `Intake decision (${decisionRes.strategy}): ${decisionRes.status} => ${JSON.stringify(decisionRes.decision)}`,
          metadata: { matchedAdrIds: decisionRes.matchedAdrIds, confidence: decisionRes.confidence },
        });
        emit("decision.completed", {
          gateId: decisionRes.gateId,
          unitId: decisionRes.unitId,
          strategy: decisionRes.strategy,
          status: decisionRes.status,
          decision: decisionRes.decision,
          confidence: decisionRes.confidence,
          needsReview: decisionRes.needsReview,
          matchedAdrIds: decisionRes.matchedAdrIds,
          elapsedMs: decisionRes.elapsedMs,
        });
        upsertNodeState(state, {
          nodeId: "decision:intake",
          stage: "intake",
          kind: "decision",
          status: decisionRes.needsReview ? "waiting_approval" : "passed",
          decisionResult: decisionRes,
        });
        if (
          decisionRes.needsReview &&
          intakeGate.onLowConfidence === "escalate_human" &&
          !state.approved
        ) {
          state.currentStage = "plan";
          return pause("decision_gate_escalation");
        }
      }

      state.currentStage = "plan";
      saveRunState(runDir, state);
    }

    if (!dryRunPlanOnly) {
      const deps = checkDependencies(runDir, state, config, runtimeMeta?.projectsDir, runtimeMeta?.pipelinesDir);
      if (deps.missing.length) return pause("dependencies", [{ owner: "work_order", inputs: deps.missing }]);
      state.dependencyRuns = deps.runs;
    }

    // Stage 2: PLAN
    if (state.currentStage === "plan") {
      checkExecution();
      upsertNodeState(state, { nodeId: "plan", stage: "plan", kind: "agent", roleId: plannerRole, status: "running" });
      emit("stage.changed", { stage: "plan", status: state.status });
      const runtimeCtx: AdapterRuntimeContext = {
        runId: state.runId,
        runDir,
        logsDir,
        worktreePath: state.targetRepo,
        silentExecMode: config.runtime.silentExecMode,
        pythonwPath: config.runtime.pythonwPath,
        onOutput: outputForwarder.push,
      };
      const contextSnippets = loadContextSnippets(state.targetRepo, spec.intent.contextFiles);
      const planBundle = hydrateContextBundle({
        homeDir: effectiveHomeDir,
        factoryRoot: configDir,
        factoryId,
        projectId: state.projectId,
        projectRepo: state.targetRepo,
        projectIntegrationMode: runtimeMeta?.project?.metadata.integrationMode,
        projectAgentsGuide: runtimeMeta?.project?.target.agentsGuide,
        pipelineId: state.pipelineId,
        roleId: plannerRole,
        runId: state.runId,
        nodeId: "plan",
        stage: "plan",
        queryText: `${spec.metadata.title} ${spec.intent.goal}`,
      });
      if (planBundle.renderedPromptPrefix) {
        contextSnippets.unshift({
          path: "__layered_context_and_adrs__",
          content: planBundle.renderedPromptPrefix,
        });
      }
      const planAttemptNum = ++roleAttemptCounter;
      const planStarted = Date.now();
      const planned = await runWithProviderFallback<ExecutionPlan>(
        plannerTargets,
        0,
        config,
        configDir,
        { riskLevel: spec.metadata.riskLevel, stage: "plan" },
        (target, execution, adapter) =>
          adapter.plan({
            providerId: target.provider,
            execution,
            role: plannerDef.roleContext,
            specView,
            contextSnippets,
            runtime: runtimeCtx,
          }),
        trackInvocation("plan"),
        (target, execution, text) =>
          outputForwarder.push({
            stage: "plan",
            role: plannerRole,
            providerId: target.provider,
            ...(execution.model ? { model: execution.model } : {}),
            ...(execution.reasoningEffort ? { reasoningEffort: execution.reasoningEffort } : {}),
            stream: "status",
            text,
          })
      );
      outputForwarder.flush();
      const planDurationMs = Date.now() - planStarted;

      state.plan = {
        ...planned.result,
        ...(planned.execution.model && !planned.result.model ? { model: planned.execution.model } : {}),
        ...(planned.execution.reasoningEffort && !planned.result.reasoningEffort
          ? { reasoningEffort: planned.execution.reasoningEffort }
          : {}),
      };
      state.providersUsed.push(planned.providerId);
      writeJsonAtomic(path.join(runDir, "plan.json"), state.plan);
      const planArtDir = writeRoleAttemptArtifacts(runDir, plannerRole, planAttemptNum, {
        contextBundle: planBundle,
        result: state.plan,
        sideEffects: [{ kind: "compiled_config", path: path.join(runDir, "plan.json") }],
      });
      recordRoleInvocation(scopeCtx, {
        factoryId,
        roleId: plannerRole,
        runId: state.runId,
        nodeId: "plan",
        stage: "plan",
        projectId: state.projectId,
        pipelineId: state.pipelineId,
        providerId: planned.providerId,
        model: state.plan.model,
        reasoningEffort: state.plan.reasoningEffort,
        success: true,
        durationMs: planDurationMs,
        summary: state.plan.summary,
        artifactDir: planArtDir,
      });
      upsertNodeState(state, {
        nodeId: "plan",
        stage: "plan",
        kind: "agent",
        roleId: plannerRole,
        status: planned.index > 0 ? "degraded_passed" : "passed",
        assignedProvider: planned.providerId,
        assignedModel: state.plan.model,
        assignedEffort: state.plan.reasoningEffort,
        attempt: {
          attempt: planAttemptNum,
          providerId: planned.providerId,
          model: state.plan.model,
          reasoningEffort: state.plan.reasoningEffort,
          status: "passed",
          durationMs: planDurationMs,
          artifactDir: planArtDir,
          ts: new Date().toISOString(),
        },
      });
      emit("provider.invoked", {
        stage: "plan",
        role: plannerRole,
        providerId: planned.providerId,
        ...(planned.execution.model ? { model: planned.execution.model } : {}),
        ...(planned.execution.reasoningEffort ? { reasoningEffort: planned.execution.reasoningEffort } : {}),
        fallbackIndex: planned.index,
        plannedFilesCount: planned.result.plannedFiles.length,
      });

      state.currentStage = "build";
      if (dryRunPlanOnly) return pause("dry_run_plan_only");
    }

    checkExecution();
    const { versions, gaps } = resolveInputs(spec, runtimeMeta?.project);
    if (gaps.length) return pause("external_inputs", gaps);
    if (!runtimeMeta?.verifierReady && !await hasVerifierCapabilities(spec, holdoutBaseDir, gitCtx)) {
      return pause("verifier_environment", [{ owner: "environment", inputs: ["aap recipe run"] }]);
    }
    const renewExpiredGrant = () => {
      const grant = expiredBuildGrant(state);
      if (!grant) return;
      if (!grant.nodeId) return pause("yellow_gate_approval");
      const confirmation = state.confirmations![grant.nodeId]!;
      confirmation.status = "review";
      return pause("node_review", [], grant.nodeId);
    };
    const renewal = renewExpiredGrant();
    if (renewal) return renewal;
    const resourceGap = () => pause("resources", [{ owner: "host", inputs: resource!.capabilities }], resource!.id);
    if (resource && !matchingResources(config, resource.capabilities).length) return resourceGap();
    for (const node of spec.executionNodes ?? []) {
      if (node.kind !== "approval" && node.kind !== "work_order") continue;
      state.confirmations ??= {};
      if (state.confirmations[node.id]?.status === "confirmed") continue;
      const startedAt = new Date().toISOString();
      const confirmation = await confirmExecutionNode(node, config, {
        runId: state.runId, specId: state.specId, risk: spec.metadata.riskLevel,
        goal: spec.intent.goal, plan: state.plan?.summary, requirements: spec.intent.requirements,
        plannedFiles: state.plan?.plannedFiles, risks: state.plan?.risks,
        ...(node.kind === "work_order" ? { upstream: node.specId, upstreamRun: state.dependencyRuns?.[node.specId] } : {}),
      });
      state.confirmations[node.id] = confirmation;
      (state.executionTimings ??= {})[node.id] = { startedAt, finishedAt: new Date().toISOString() };
      checkExecution();
      if (confirmation.status !== "confirmed") return pause("node_review", [], node.id);
    }
    if (spec.metadata.riskLevel === "yellow" && !state.approved) return pause("yellow_gate_approval");
    if (resource) {
      const startedAt = new Date().toISOString();
      lease = reserveResource(effectiveHomeDir, matchingResources(config, resource.capabilities));
      if (!lease) return resourceGap();
      state.resourceId = lease.id;
      (state.executionTimings ??= {})[resource.id] = { startedAt, finishedAt: new Date().toISOString() };
      (state.confirmations ??= {})[resource.id] = { status: "confirmed", source: "evidence" };
    }
    if (spec.metadata.riskLevel === "yellow" && state.approved && !state.operatorActions?.length) {
      state.operatorActions = ["approve"];
    }
    checkExecution();
    if (fs.existsSync(state.worktreePath)) throw new Error("Worktree path already exists");
    if (await resolveBase(state.targetRepo, state.baseBranch, gitCtx) !== state.baseSha) {
      throw new Error("Git base changed before build. Replan as a new run.");
    }
    state.inputVersions = versions;
    state.inputDigest = runSnapshot(state, spec, config, runtimeMeta?.pipeline);
    assertFresh(state.inputDigest, versions);
    const expiredBeforeBuild = renewExpiredGrant();
    if (expiredBeforeBuild) return expiredBeforeBuild;
    saveRunState(runDir, state);
    await createWorktree(
      state.targetRepo, state.baseSha!, state.worktreeBranch, state.worktreePath, gitCtx
    );
    state.worktreeCreated = true;
    saveRunState(runDir, state);
    upsertWorkspaceRecord(configDir, {
      workspaceId,
      factoryId,
      projectId: state.projectId,
      pipelineId: state.pipelineId,
      runId: state.runId,
      specId: state.specId,
      targetRepo: state.targetRepo,
      baseBranch: state.baseBranch,
      worktreeBranch: state.worktreeBranch,
      worktreePath: state.worktreePath,
      ownerRoles: [plannerRole, builderRole],
      status: "active",
    });
    recordSideEffect(configDir, runDir, {
      factoryId,
      projectId: state.projectId,
      pipelineId: state.pipelineId,
      runId: state.runId,
      roleId: builderRole,
      nodeId: "build",
      kind: "git_worktree",
      path: state.worktreePath,
      summary: `Isolated worktree on branch '${state.worktreeBranch}' from '${state.baseBranch}'`,
    });

    const worktreeRuntime: AdapterRuntimeContext = {
      runId: state.runId,
      runDir,
      logsDir,
      worktreePath: state.worktreePath,
      silentExecMode: config.runtime.silentExecMode,
      pythonwPath: config.runtime.pythonwPath,
      onOutput: outputForwarder.push,
    };

    let repairFeedback: string | undefined;

    // Stages 3-5: BUILD -> VERIFY -> REPAIR loop
    while (true) {
      checkExecution();

      if (state.repairRound) assertFresh(state.inputDigest, versions);
      const roundNumber = state.repairRound + 1;
      const buildNodeId = state.repairRound === 0 ? "build" : `repair-${roundNumber}`;
      state.currentStage = state.repairRound === 0 ? "build" : "repair";
      upsertNodeState(state, {
        nodeId: buildNodeId,
        stage: state.currentStage,
        kind: "agent",
        roleId: builderRole,
        status: "running",
        worktreeId: workspaceId,
      });
      saveRunState(runDir, state);
      emit("stage.changed", { stage: state.currentStage, round: roundNumber });

      const contextSnippets = loadContextSnippets(state.worktreePath, spec.intent.contextFiles);
      const buildBundle = hydrateContextBundle({
        homeDir: effectiveHomeDir,
        factoryRoot: configDir,
        factoryId,
        projectId: state.projectId,
        projectRepo: state.targetRepo,
        projectIntegrationMode: runtimeMeta?.project?.metadata.integrationMode,
        projectAgentsGuide: runtimeMeta?.project?.target.agentsGuide,
        pipelineId: state.pipelineId,
        roleId: builderRole,
        runId: state.runId,
        nodeId: buildNodeId,
        stage: state.currentStage,
        queryText: `${spec.metadata.title} ${spec.intent.goal} ${repairFeedback ?? ""}`,
      });
      if (buildBundle.renderedPromptPrefix) {
        contextSnippets.unshift({
          path: "__layered_context_and_adrs__",
          content: buildBundle.renderedPromptPrefix,
        });
      }
      const startBuilderIdx = Math.min(state.builderRouteIndex, builderTargets.length - 1);
      const buildAttemptNum = ++roleAttemptCounter;
      const built = await runWithProviderFallback<BuildOutcome>(
        builderTargets,
        startBuilderIdx,
        config,
        configDir,
        {
          riskLevel: spec.metadata.riskLevel,
          stage: state.repairRound === 0 ? "build" : "repair",
          round: roundNumber,
        },
        (target, execution, adapter) =>
          adapter.build({
            providerId: target.provider,
            execution,
            role: builderDef.roleContext,
            specView,
            plan: state.plan!,
            round: roundNumber,
            contextSnippets,
            repairFeedback,
            runtime: worktreeRuntime,
          }),
        trackInvocation(buildNodeId),
        (target, execution, text) =>
          outputForwarder.push({
            stage: state.currentStage,
            role: builderRole,
            providerId: target.provider,
            ...(execution.model ? { model: execution.model } : {}),
            ...(execution.reasoningEffort ? { reasoningEffort: execution.reasoningEffort } : {}),
            stream: "status",
            text,
          })
      );
      outputForwarder.flush();

      state.providersUsed.push(built.providerId);
      const buildArtDir = writeRoleAttemptArtifacts(runDir, builderRole, buildAttemptNum, {
        contextBundle: buildBundle,
        result: built.result,
        sideEffects: {
          operationsApplied: built.result.operationsApplied,
          rawLogPath: built.result.rawLogPath,
          worktreePath: state.worktreePath,
        },
      });
      recordRoleInvocation(scopeCtx, {
        factoryId,
        roleId: builderRole,
        runId: state.runId,
        nodeId: buildNodeId,
        stage: state.currentStage,
        projectId: state.projectId,
        pipelineId: state.pipelineId,
        providerId: built.providerId,
        model: built.execution.model ?? built.result.model,
        reasoningEffort: built.execution.reasoningEffort ?? built.result.reasoningEffort,
        success: true,
        durationMs: built.result.durationMs,
        summary: built.result.summary,
        worktreePath: state.worktreePath,
        artifactDir: buildArtDir,
      });
      if (built.result.rawLogPath) {
        recordSideEffect(configDir, runDir, {
          factoryId,
          projectId: state.projectId,
          pipelineId: state.pipelineId,
          runId: state.runId,
          roleId: builderRole,
          nodeId: buildNodeId,
          providerId: built.providerId,
          kind: "role_log",
          path: built.result.rawLogPath,
          summary: `Builder round ${roundNumber} log (${built.providerId})`,
        });
      }
      upsertNodeState(state, {
        nodeId: buildNodeId,
        stage: state.currentStage,
        kind: "agent",
        roleId: builderRole,
        status: built.index > startBuilderIdx ? "degraded_passed" : "passed",
        assignedProvider: built.providerId,
        assignedModel: built.execution.model ?? built.result.model,
        assignedEffort: built.execution.reasoningEffort ?? built.result.reasoningEffort,
        worktreeId: workspaceId,
        attempt: {
          attempt: buildAttemptNum,
          providerId: built.providerId,
          model: built.execution.model ?? built.result.model,
          reasoningEffort: built.execution.reasoningEffort ?? built.result.reasoningEffort,
          status: "passed",
          durationMs: built.result.durationMs,
          artifactDir: buildArtDir,
          ts: new Date().toISOString(),
        },
      });
      emit("provider.invoked", {
        stage: state.currentStage,
        role: builderRole,
        providerId: built.providerId,
        ...(built.execution.model ? { model: built.execution.model } : {}),
        ...(built.execution.reasoningEffort ? { reasoningEffort: built.execution.reasoningEffort } : {}),
        fallbackIndex: built.index,
        round: roundNumber,
        durationMs: built.result.durationMs,
      });
      checkExecution();
      state.currentStage = "verify";
      const verifyNodeId = `verify-r${roundNumber}`;
      upsertNodeState(state, { nodeId: verifyNodeId, stage: "verify", kind: "shell", status: "running" });
      saveRunState(runDir, state);
      emit("stage.changed", { stage: "verify", round: roundNumber });

      if (resource) assertFresh(state.inputDigest, versions);
      const verification = await runVerificationSuite({
        spec,
        runId: state.runId,
        worktreePath: state.worktreePath,
        holdoutBaseDir,
        logsDir,
        defaultTimeoutSec: stepTimeoutSec,
        inputVersions: versions,
        resourceId: state.resourceId,
        checkExecution,
        silentExecMode: config.runtime.silentExecMode,
        pythonwPath: config.runtime.pythonwPath,
        roleWriteDirs: builderDef.roleContext.capabilities.writeDirs,
        roleDenyDirs: builderDef.roleContext.capabilities.denyDirs,
      });

      state.lastChecks = verification.checks;
      upsertNodeState(state, { nodeId: verifyNodeId, stage: "verify", kind: "shell",
        status: verification.allPassed && verification.scopePassed ? "passed" : "failed" });
      changedFiles = verification.changedFiles;
      scopeViolations = verification.scopeViolations;
      emit("check.completed", {
        round: roundNumber,
        allPassed: verification.allPassed,
        scopePassed: verification.scopePassed,
        passedCount: verification.checks.filter((c) => c.passed).length,
        totalCount: verification.checks.length,
      });

      // Hard-stop on scope violation (defense in depth)
      if (!verification.scopePassed) {
        state.status = "failed_scope_violation";
        state.currentStage = "gate";
        saveRunState(runDir, state);
        const receipt = writeRunReceipt(runDir, state, spec, changedFiles, scopeViolations, ledgerPath);
        emit("session.failed", { status: state.status, scopeViolations });
        return receipt;
      }

      checkExecution();
      let reviewApproved = true;
      let reviewFeedback = "";

      // Independent Read-Only Review when deterministic & holdout checks pass
      const reviewEnabled = spec.gates.review?.enabled !== false;
      const requireApprove = spec.gates.review?.requireApprove !== false;

      if (verification.allPassed && reviewEnabled) {
        const reviewNodeId = `review-r${roundNumber}`;
        upsertNodeState(state, {
          nodeId: reviewNodeId,
          stage: "verify",
          kind: "agent",
          roleId: reviewerRole,
          status: "running",
          worktreeId: workspaceId,
        });
        updateWorkspaceStatus(configDir, workspaceId, { ownerRole: reviewerRole });
        const diff = await getWorktreeDiff(state.worktreePath, 24000, gitCtx);
        const reviewBundle = hydrateContextBundle({
          homeDir: effectiveHomeDir,
          factoryRoot: configDir,
          factoryId,
          projectId: state.projectId,
          projectRepo: state.targetRepo,
          projectIntegrationMode: runtimeMeta?.project?.metadata.integrationMode,
          projectAgentsGuide: runtimeMeta?.project?.target.agentsGuide,
          pipelineId: state.pipelineId,
          roleId: reviewerRole,
          runId: state.runId,
          nodeId: reviewNodeId,
          stage: "review",
          queryText: `${spec.metadata.title} ${changedFiles.join(" ")}`,
        });
        const reviewAttemptNum = ++roleAttemptCounter;
        const reviewed = await runWithProviderFallback<ReviewOutcome>(
          reviewerTargets,
          0,
          config,
          configDir,
          { riskLevel: spec.metadata.riskLevel, stage: "review", round: roundNumber },
          (target, execution, adapter) =>
            adapter.review({
              providerId: target.provider,
              execution,
              role: reviewerDef.roleContext,
              specView,
              plan: state.plan!,
              diff: reviewBundle.renderedPromptPrefix
                ? `${reviewBundle.renderedPromptPrefix}\n\n---\n\n${diff}`
                : diff,
              changedFiles,
              checks: verification.checks,
              runtime: worktreeRuntime,
            }),
          trackInvocation(reviewNodeId),
          (target, execution, text) =>
            outputForwarder.push({
              stage: "verify",
              role: reviewerRole,
              providerId: target.provider,
              ...(execution.model ? { model: execution.model } : {}),
              ...(execution.reasoningEffort ? { reasoningEffort: execution.reasoningEffort } : {}),
              stream: "status",
              text,
            })
        );
        outputForwarder.flush();
        state.lastReview = {
          ...reviewed.result,
          ...(reviewed.execution.model && !reviewed.result.model ? { model: reviewed.execution.model } : {}),
          ...(reviewed.execution.reasoningEffort && !reviewed.result.reasoningEffort
            ? { reasoningEffort: reviewed.execution.reasoningEffort }
            : {}),
        };
        state.providersUsed.push(reviewed.providerId);
        const reviewArtDir = writeRoleAttemptArtifacts(runDir, reviewerRole, reviewAttemptNum, {
          contextBundle: reviewBundle,
          result: state.lastReview,
          sideEffects: { changedFiles, approved: state.lastReview.approved },
        });
        recordRoleInvocation(scopeCtx, {
          factoryId,
          roleId: reviewerRole,
          runId: state.runId,
          nodeId: reviewNodeId,
          stage: "review",
          projectId: state.projectId,
          pipelineId: state.pipelineId,
          providerId: reviewed.providerId,
          model: state.lastReview.model,
          reasoningEffort: state.lastReview.reasoningEffort,
          success: state.lastReview.approved,
          durationMs: state.lastReview.durationMs,
          summary: state.lastReview.summary,
          worktreePath: state.worktreePath,
          artifactDir: reviewArtDir,
        });
        upsertNodeState(state, {
          nodeId: reviewNodeId,
          stage: "verify",
          kind: "agent",
          roleId: reviewerRole,
          status: state.lastReview.approved
            ? reviewed.index > 0
              ? "degraded_passed"
              : "passed"
            : "failed",
          assignedProvider: reviewed.providerId,
          assignedModel: state.lastReview.model,
          assignedEffort: state.lastReview.reasoningEffort,
          worktreeId: workspaceId,
          attempt: {
            attempt: reviewAttemptNum,
            providerId: reviewed.providerId,
            model: state.lastReview.model,
            reasoningEffort: state.lastReview.reasoningEffort,
            status: state.lastReview.approved ? "passed" : "failed",
            durationMs: state.lastReview.durationMs,
            artifactDir: reviewArtDir,
            ts: new Date().toISOString(),
          },
        });
        emit("review.completed", {
          providerId: reviewed.providerId,
          ...(reviewed.execution.model ? { model: reviewed.execution.model } : {}),
          ...(reviewed.execution.reasoningEffort ? { reasoningEffort: reviewed.execution.reasoningEffort } : {}),
          fallbackIndex: reviewed.index,
          approved: reviewed.result.approved,
          blockersCount: reviewed.result.blockers.length,
          durationMs: reviewed.result.durationMs,
        });
        if (requireApprove && !reviewed.result.approved) {
          reviewApproved = false;
          reviewFeedback = [
            `Independent review rejected changes (${reviewed.result.providerId}): ${reviewed.result.summary}`,
            ...reviewed.result.blockers.map((b) => `- Blocker: ${b}`),
          ].join("\n");
        }
      }

      if (verification.allPassed && reviewApproved) {
        // Stage 6: GATE & COMMIT
        checkExecution();
        upsertNodeState(state, { nodeId: "gate", stage: "gate", kind: "shell", status: "running" });
        saveRunState(runDir, state);
        emit("stage.changed", { stage: "gate", round: roundNumber });
        if (await resolveBase(state.worktreePath, "HEAD", gitCtx) !== state.baseSha) {
          throw new Error("Unexpected Git commit in worktree");
        }
        assertFresh(state.inputDigest, versions);
        checkExecution();
        if (config.runtime.commitMode === "commit") {
          state.commitSha = await commitWorktree(
            state.worktreePath,
            `factory(${spec.metadata.id}): ${spec.metadata.title} [run:${state.runId}]`,
            gitCtx
          );
          const committedFiles = await getCommittedChangedFiles(state.worktreePath, state.baseSha!, gitCtx);
          if (committedFiles.length > 0) changedFiles = committedFiles;
        }
        state.status = "passed";
        state.currentStage = "gate";
        upsertNodeState(state, {
          nodeId: "gate",
          stage: "gate",
          kind: "shell",
          status: "passed",
          worktreeId: workspaceId,
        });
        saveRunState(runDir, state);

        if (state.commitSha && config.defaults.cleanupWorktreeOnPass) {
          await removeWorktree(state.targetRepo, state.worktreePath, state.worktreeBranch, false, gitCtx);
          updateWorkspaceStatus(configDir, workspaceId, {
            status: "pruned",
            commitSha: state.commitSha,
            changedFilesCount: changedFiles.length,
            prunedAt: new Date().toISOString(),
          });
        } else {
          updateWorkspaceStatus(configDir, workspaceId, {
            status: state.commitSha ? "awaiting_merge" : "active",
            commitSha: state.commitSha,
            changedFilesCount: changedFiles.length,
          });
        }
        recordSideEffect(configDir, runDir, {
          factoryId,
          projectId: state.projectId,
          pipelineId: state.pipelineId,
          runId: state.runId,
          nodeId: "gate",
          kind: "code_diff",
          path: state.worktreePath,
          summary: state.commitSha
            ? `Verified ${changedFiles.length} file(s) at ${state.commitSha} on ${state.worktreeBranch}`
            : `Verified ${changedFiles.length} file(s) without committing`,
          metadata: { commitSha: state.commitSha, changedFiles },
        });
        // Persist Project / Pipeline / Factory durable state & ledgers
        if (state.projectId) {
          updateScopeState("project", state.projectId, scopeCtx, {
            lastPassedRunId: state.runId,
            lastCommitSha: state.commitSha,
            lastBranch: state.worktreeBranch,
            lastChangedFiles: changedFiles,
          });
          appendScopeLedger("project", state.projectId, scopeCtx, {
            runId: state.runId,
            specId: state.specId,
            status: "passed",
            commitSha: state.commitSha,
            branch: state.worktreeBranch,
            changedFilesCount: changedFiles.length,
          });
        }
        if (state.pipelineId) {
          updateScopeState("pipeline", state.pipelineId, scopeCtx, {
            lastRunId: state.runId,
            lastStatus: "passed",
            lastRepairRounds: state.repairRound,
          });
          appendScopeLedger("pipeline", state.pipelineId, scopeCtx, {
            runId: state.runId,
            specId: state.specId,
            projectId: state.projectId,
            status: "passed",
            repairRounds: state.repairRound,
          });
        }
        updateScopeState("factory", factoryId, scopeCtx, {
          lastRunId: state.runId,
          lastStatus: "passed",
        });

        const receipt = writeRunReceipt(runDir, state, spec, changedFiles, [], ledgerPath);
        emit("session.completed", {
          status: "passed",
          commitSha: state.commitSha,
          changedFilesCount: changedFiles.length,
        });
        return receipt;
      }

      // Track same-cause failure escalation
      const currentFingerprint = verification.allPassed
        ? `review:${reviewFeedback.slice(0, 120)}`
        : verification.failureFingerprint;

      if (currentFingerprint && currentFingerprint === state.lastFailureFingerprint) {
        state.consecutiveSameCauseFailures += 1;
      } else {
        state.lastFailureFingerprint = currentFingerprint;
        state.consecutiveSameCauseFailures = 1;
      }

      if (
        state.consecutiveSameCauseFailures >= escalateAfterSameCause &&
        state.builderRouteIndex + 1 < builderTargets.length
      ) {
        state.builderRouteIndex += 1;
        state.consecutiveSameCauseFailures = 0;
        const nextTarget = builderTargets[state.builderRouteIndex]!;
        const nextLabel = nextTarget.model
          ? `${nextTarget.provider} (${nextTarget.model})`
          : nextTarget.provider;
        state.warnings.push(
          `Escalated builder provider to '${nextLabel}' after ${escalateAfterSameCause} consecutive same-cause failures.`
        );
      }

      if (state.repairRound >= maxRepairRounds) {
        state.status = "failed_exhausted";
        state.currentStage = "gate";
        saveRunState(runDir, state);
        const receipt = writeRunReceipt(runDir, state, spec, changedFiles, scopeViolations, ledgerPath);
        emit("session.failed", { status: state.status, repairRound: state.repairRound });
        return receipt;
      }

      state.repairRound += 1;
      repairFeedback = verification.allPassed
        ? reviewFeedback
        : verification.redactedFeedbackForBuilder;
      saveRunState(runDir, state);
    }
  } catch (err) {
    outputForwarder.flush();
    const isCancelled = (err instanceof Error && err.name === "AbortError") || Boolean(signal?.aborted);
    for (const node of state.nodes) {
      if (node.status === "running") {
        node.status = "failed";
        node.finishedAt = new Date().toISOString();
      }
    }
    state.status = isCancelled ? "cancelled" : "failed_error";
    if (isCancelled && signal?.aborted) (state.operatorActions ??= []).push("cancel");
    state.error = err instanceof Error ? err.message : String(err);
    saveRunState(runDir, state);
    if (state.worktreeCreated && fs.existsSync(state.worktreePath)) {
      try {
        changedFiles = await getChangedFiles(state.worktreePath, gitCtx);
      } catch {
        // ignore
      }
    }
    const receipt = writeRunReceipt(runDir, state, spec, changedFiles, scopeViolations, ledgerPath);
    emit(isCancelled ? "session.cancelled" : "session.failed", {
      status: state.status,
      error: state.error,
    });
    return receipt;
  } finally {
    lease?.release();
  }
}

export async function runWorkOrder(opts: RunWorkOrderOptions): Promise<RunReceipt> {
  const absConfigPath = path.resolve(opts.configPath);
  const configDir = path.dirname(absConfigPath);
  const config = loadFactoryConfig(absConfigPath, { homeDir: opts.homeDir });

  const absSpecPath = path.resolve(opts.specPath);
  const specDir = path.dirname(absSpecPath);
  const projectsDir = opts.projectsDir ?? path.join(configDir, "projects");
  const pipelinesDir = opts.pipelinesDir ?? path.join(configDir, "pipelines");
  const resolved = resolveEffectiveWorkOrder(absSpecPath, config, { projectsDir, pipelinesDir });
  const spec = resolved.spec;

  const runId = opts.runId ?? generateRunId(spec.metadata.id);
  const runsDir = opts.runsDir ? path.resolve(opts.runsDir) : resolveRunsDir(config, configDir);
  checkRunId(runId);
  const targetRepo = resolveTargetRepo(spec, specDir);
  const workflowVersion = resolved.projectId
    ? pinWorkflow(configDir, opts.factoryId ?? path.basename(configDir), resolved.projectId, resolved.pipeline, {
      spec, targetRepo, registeredRepo: resolved.project?.target.repo,
    })
    : undefined;
  const runDir = path.join(runsDir, runId);
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(runDir);

  const branchPrefix = spec.target.branchPrefix ?? "factory/";
  const worktreeBranch = `${branchPrefix}${runId}`;
  const worktreePath = config.runtime.worktreesDir
    ? path.resolve(configDir, config.runtime.worktreesDir, runId)
    : path.join(runDir, "worktree");

  const now = new Date().toISOString();
  const state: RunState = {
    apiVersion: "software-factory/v1",
    kind: "RunState",
    runId,
    ...(opts.factoryId ? { factoryId: opts.factoryId } : {}),
    ...(resolved.projectId ? { projectId: resolved.projectId } : {}),
    ...(resolved.pipelineId ? { pipelineId: resolved.pipelineId } : {}),
    specId: spec.metadata.id,
    workflowVersion,
    executionNodes: spec.executionNodes,
    nodePolicyDigest: spec.executionNodes?.some(n => n.decisionGate) ? nodePolicyDigest(config) : undefined,
    operatorActions: [],
    requirementId: spec.metadata.requirementId ?? spec.metadata.id,
    specPath: absSpecPath,
    configPath: absConfigPath,
    status: "running",
    currentStage: "intake",
    approved: opts.approve === true,
    startedAt: now,
    updatedAt: now,
    targetRepo,
    baseBranch: spec.target.baseBranch ?? "",
    worktreeBranch,
    worktreePath,
    worktreeCreated: false,
    plan: null,
    repairRound: 0,
    consecutiveSameCauseFailures: 0,
    lastFailureFingerprint: null,
    builderRouteIndex: 0,
    ...(opts.reasoningEffort ? { reasoningEffortOverride: opts.reasoningEffort } : {}),
    providersUsed: [],
    lastChecks: [],
    lastReview: null,
    commitSha: null,
    warnings: [],
    error: null,
  };

  saveRunState(runDir, state);
  opts.onEvent?.("session.created", {
    runId,
    specId: spec.metadata.id,
    ...(resolved.projectId ? { projectId: resolved.projectId } : {}),
    ...(resolved.pipelineId ? { pipelineId: resolved.pipelineId } : {}),
    riskLevel: spec.metadata.riskLevel,
    dryRunPlanOnly: Boolean(opts.dryRunPlanOnly),
  });
  return executePipeline(
    state,
    spec,
    config,
    configDir,
    runDir,
    Boolean(opts.dryRunPlanOnly),
    opts.onEvent,
    opts.signal,
    {
      homeDir: opts.homeDir,
      projectsDir, pipelinesDir,
      project: resolved.project,
      pipeline: resolved.pipeline,
    }
  );
}

export class StillWaiting extends Error {}

export async function prepareResume(opts: ResumeRunOptions): Promise<() => Promise<RunReceipt>> {
  checkRunId(opts.runId);
  const absConfigPath = path.resolve(opts.configPath);
  const configDir = path.dirname(absConfigPath);
  const config = loadFactoryConfig(absConfigPath, { homeDir: opts.homeDir });
  const runsDir = opts.runsDir ? path.resolve(opts.runsDir) : resolveRunsDir(config, configDir);
  const runDir = path.join(runsDir, opts.runId);
  if (!fs.existsSync(runDir)) throw new Error("Unknown run");
  const release = claim(path.join(runDir, "resume.lock"));
  try {
    const state = loadRunState(runDir);
    if (opts.expectedReceiptDigest !== undefined &&
        digest(JSON.parse(fs.readFileSync(path.join(runDir, "receipt.json"), "utf8"))) !== opts.expectedReceiptDigest) {
      throw new Error("Stale waiting receipt");
    }
    if (state.status !== "paused_for_approval" && state.status !== "waiting_inputs") {
      throw new Error(`Run is not waiting (${state.status}). Inspect any side effects before starting a new run.`);
    }
    if (!state.wait || !state.inputDigest || !state.inputVersions || !state.baseSha ||
        !Number.isFinite(Date.parse(state.wait.since)) || !["plan", "build"].includes(state.currentStage)) {
      throw new Error("Missing resume snapshot. Replan as a new run.");
    }
    if (state.wait.approvalId !== opts.approvalId) throw new Error("Missing or stale approval id");
    if (state.status === "paused_for_approval" && opts.approve !== true) throw new Error("Explicit approval required");
    if (state.runId !== opts.runId || state.configPath !== absConfigPath ||
        (opts.factoryId && state.factoryId !== opts.factoryId)) throw new Error("Run identity changed");
    const projectsDir = opts.projectsDir ?? path.join(configDir, "projects");
    const pipelinesDir = opts.pipelinesDir ?? path.join(configDir, "pipelines");
    const { spec, project, pipeline } = resolveEffectiveWorkOrder(state.specPath, config, { projectsDir, pipelinesDir });
    const base = await resolveBase(state.targetRepo, state.baseBranch, config.runtime);
    if (base !== state.baseSha || spec.metadata.riskLevel === "red" ||
        resolveTargetRepo(spec, path.dirname(state.specPath)) !== state.targetRepo ||
        runSnapshot(state, spec, config, pipeline) !== state.inputDigest) {
      throw new Error("Run inputs, permissions or Git base changed. Replan as a new run.");
    }
    const deps = checkDependencies(runDir, state, config, projectsDir, pipelinesDir);
    if (deps.missing.length) throw new StillWaiting("Upstream work orders are not ready");
    const resource = spec.executionNodes?.find(n => n.kind === "resource");
    if (resource && state.wait.reason === "resources" && !matchingResources(config, resource.capabilities).length) {
      throw new StillWaiting("No matching resource");
    }
    const { versions, gaps } = resolveInputs(spec, project);
    if (Object.entries(state.inputVersions ?? {}).some(([id, version]) => versions[id] !== version)) {
      throw new Error("External input version changed. Replan as a new run.");
    }
    if (state.wait.reason === "external_inputs" && gaps.length) throw new StillWaiting("External inputs still missing");
    const verifierReady = state.wait.reason === "verifier_environment";
    if (verifierReady &&
        !await hasVerifierCapabilities(spec, path.join(configDir, "holdout"), config.runtime)) {
      throw new StillWaiting("Verifier environment still unavailable");
    }
    if (state.plan && digest(JSON.parse(fs.readFileSync(path.join(runDir, "plan.json"), "utf8"))) !== digest(state.plan)) {
      throw new Error("Plan changed. Replan as a new run.");
    }
    const { approvalId, nodeId } = state.wait;
    const approved = opts.approve === true && state.status === "paused_for_approval";
    if (approved) (state.operatorActions ??= []).push("approve");
    if (approved && state.wait.reason === "node_review") {
      const id = state.wait.nodeId!;
      const prior = state.confirmations?.[id];
      if (prior?.status !== "review") throw new Error("Missing node review");
      state.confirmations![id] = { ...prior, status: "confirmed", source: "human" };
    }
    // Only a yellow-gate approval authorizes that transition. Intake review and previews have narrower scope.
    state.approved = approved && state.wait.reason === "yellow_gate_approval";
    if (approved && state.wait.reason === "decision_gate_escalation") {
      upsertNodeState(state, { nodeId: "decision:intake", stage: "intake", kind: "decision", status: "passed" });
    }
    assertTimeLimits(spec, approved);
    if (opts.approvalExpiresAt !== undefined && !(Date.parse(opts.approvalExpiresAt) > Date.now())) {
      throw new Error("Host approval expired");
    }
    if (opts.reasoningEffort) state.reasoningEffortOverride = opts.reasoningEffort;
    const latestState = loadRunState(runDir);
    if (latestState.status !== state.status || latestState.updatedAt !== state.updatedAt) throw new Error("Run state changed");
    if (approved) {
      const receipt: RunReceipt = JSON.parse(fs.readFileSync(path.join(runDir, "receipt.json"), "utf8"));
      const expectedReceiptDigest = digest(receipt);
      if (!matchesWaitingReceipt(state, receipt) ||
          (opts.expectedReceiptDigest !== undefined && opts.expectedReceiptDigest !== expectedReceiptDigest)) {
        throw new Error("Stale waiting receipt");
      }
      recordApprovalDecision(state, "approve", { ...opts, expectedReceiptDigest });
    }
    state.status = "running";
    state.error = null;
    saveRunState(runDir, state);
    if (approved) {
      try {
        opts.onEvent?.("session.approved", { stage: state.currentStage, approvalId, nodeId });
      } catch {
        // Observers cannot interrupt a claimed run.
      }
    }
    return () => executePipeline(state, spec, config, configDir, runDir, false, opts.onEvent, opts.signal, {
      homeDir: opts.homeDir, projectsDir, pipelinesDir, project, pipeline, verifierReady,
    });
  } finally {
    release();
  }
}

export async function resumeRun(opts: ResumeRunOptions): Promise<RunReceipt> {
  const execute = await prepareResume(opts);
  return execute();
}
