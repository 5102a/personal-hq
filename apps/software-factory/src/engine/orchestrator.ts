import crypto from "node:crypto";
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
  StageName,
  WorkOrder,
} from "../types.js";
import { runVerificationSuite } from "../verifier/verifier.js";
import {
  commitWorktree,
  createWorktree,
  getChangedFiles,
  getCommittedChangedFiles,
  getWorktreeDiff,
  inspectRepo,
  removeWorktree,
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
  let roleAttemptCounter = 0;

  const emit = (type: FactoryEventType, payload: Record<string, unknown> = {}) => {
    try {
      onEvent?.(type, payload);
    } catch {
      // Never allow observer errors to break pipeline execution
    }
  };
  const checkCancelled = () => {
    if (signal?.aborted) {
      const err = new Error("Session cancelled by operator");
      err.name = "AbortError";
      throw err;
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
  const maxTotalMs = (spec.limits?.maxTotalMinutes ?? config.defaults.maxTotalMinutes) * 60_000;

  const plannerRole = spec.pipeline?.roles?.planner ?? "planner";
  const builderRole = spec.pipeline?.roles?.builder ?? "builder";
  const reviewerRole = spec.pipeline?.roles?.reviewer ?? "reviewer";

  const roleResolveOpts = {
    pipelineEffort: spec.pipeline?.reasoningEffort,
    runtimeEffortOverride: state.reasoningEffortOverride,
  };

  const plannerDef = resolveRoleDefinition(
    config,
    plannerRole,
    spec.pipeline?.roleOverrides?.[plannerRole] ?? spec.pipeline?.roleOverrides?.planner,
    configDir,
    roleResolveOpts
  );
  const builderDef = resolveRoleDefinition(
    config,
    builderRole,
    spec.pipeline?.roleOverrides?.[builderRole] ?? spec.pipeline?.roleOverrides?.builder,
    configDir,
    roleResolveOpts
  );
  const reviewerDef = resolveRoleDefinition(
    config,
    reviewerRole,
    spec.pipeline?.roleOverrides?.[reviewerRole] ?? spec.pipeline?.roleOverrides?.reviewer,
    configDir,
    roleResolveOpts
  );

  const plannerTargets = plannerDef.targets;
  const builderTargets = builderDef.targets;
  const reviewerTargets = reviewerDef.targets;

  const specView = toSanitizedSpecView(spec);
  let changedFiles: string[] = [];
  let scopeViolations: string[] = [];

  try {
    // Stage 1: INTAKE
    if (state.currentStage === "intake") {
      checkCancelled();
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
          state.status = "paused_for_approval";
          state.currentStage = "plan";
          saveRunState(runDir, state);
          const receipt = writeRunReceipt(runDir, state, spec, [], [], ledgerPath);
          emit("session.paused", { reason: "decision_gate_escalation", nextStage: "plan" });
          return receipt;
        }
      }

      state.currentStage = "plan";
      saveRunState(runDir, state);
    }

    // Stage 2: PLAN
    if (state.currentStage === "plan") {
      checkCancelled();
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

      if (dryRunPlanOnly) {
        state.status = "paused_for_approval";
        state.currentStage = "build";
        saveRunState(runDir, state);
        const receipt = writeRunReceipt(runDir, state, spec, [], [], ledgerPath);
        emit("session.paused", { reason: "dry_run_plan_only", nextStage: "build" });
        return receipt;
      }

      // Yellow Gate: pause for human approval after PLAN unless --approve passed
      const onYellow = spec.governance?.onYellow ?? "pause_for_approval";
      if (spec.metadata.riskLevel === "yellow" && onYellow === "pause_for_approval" && !state.approved) {
        state.status = "paused_for_approval";
        state.currentStage = "build";
        saveRunState(runDir, state);
        const receipt = writeRunReceipt(runDir, state, spec, [], [], ledgerPath);
        emit("session.paused", { reason: "yellow_gate_approval", nextStage: "build" });
        return receipt;
      }

      state.currentStage = "build";
      saveRunState(runDir, state);
    }

    // Ensure isolated git worktree exists before BUILD/VERIFY/REPAIR
    if (!fs.existsSync(state.worktreePath)) {
      await createWorktree(
        state.targetRepo,
        state.baseBranch,
        state.worktreeBranch,
        state.worktreePath,
        gitCtx
      );
    }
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
      checkCancelled();
      if (Date.now() - Date.parse(state.startedAt) > maxTotalMs) {
        throw new Error(`Exceeded maxTotalMinutes budget (${spec.limits?.maxTotalMinutes ?? config.defaults.maxTotalMinutes}m)`);
      }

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
      checkCancelled();
      state.currentStage = "verify";
      saveRunState(runDir, state);
      emit("stage.changed", { stage: "verify", round: roundNumber });

      const verification = await runVerificationSuite({
        spec,
        runId: state.runId,
        worktreePath: state.worktreePath,
        holdoutBaseDir,
        logsDir,
        defaultTimeoutSec: stepTimeoutSec,
        silentExecMode: config.runtime.silentExecMode,
        pythonwPath: config.runtime.pythonwPath,
        roleWriteDirs: builderDef.roleContext.capabilities.writeDirs,
        roleDenyDirs: builderDef.roleContext.capabilities.denyDirs,
      });

      state.lastChecks = verification.checks;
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

      let reviewApproved = true;
      let reviewFeedback = "";

      // Independent Read-Only Review when deterministic & holdout checks pass
      const reviewEnabled = spec.gates.review?.enabled !== false;
      const requireApprove = spec.gates.review?.requireApprove !== false;

      if (verification.allPassed && reviewEnabled) {
        checkCancelled();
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
        checkCancelled();
        emit("stage.changed", { stage: "gate", round: roundNumber });
        state.commitSha = await commitWorktree(
          state.worktreePath,
          `factory(${spec.metadata.id}): ${spec.metadata.title} [run:${state.runId}]`,
          gitCtx
        );
        const committedFiles = await getCommittedChangedFiles(
          state.worktreePath,
          state.baseBranch,
          gitCtx
        );
        if (committedFiles.length > 0) {
          changedFiles = committedFiles;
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

        if (config.defaults.cleanupWorktreeOnPass) {
          await removeWorktree(state.targetRepo, state.worktreePath, state.worktreeBranch, false, gitCtx);
          updateWorkspaceStatus(configDir, workspaceId, {
            status: "pruned",
            commitSha: state.commitSha,
            changedFilesCount: changedFiles.length,
            prunedAt: new Date().toISOString(),
          });
        } else {
          updateWorkspaceStatus(configDir, workspaceId, {
            status: "awaiting_merge",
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
          summary: `Committed ${changedFiles.length} file(s) at ${state.commitSha ?? "HEAD"} on ${state.worktreeBranch}`,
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
    state.status = isCancelled ? "cancelled" : "failed_error";
    state.error = err instanceof Error ? err.message : String(err);
    saveRunState(runDir, state);
    if (fs.existsSync(state.worktreePath)) {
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
  const runDir = path.join(runsDir, runId);
  fs.mkdirSync(runDir, { recursive: true });

  const targetRepo = resolveTargetRepo(spec, specDir);
  const branchPrefix = spec.target.branchPrefix ?? "factory/";
  const worktreeBranch = `${branchPrefix}${runId}`;
  const worktreePath = path.join(runDir, "worktree");

  const now = new Date().toISOString();
  const state: RunState = {
    apiVersion: "software-factory/v1",
    kind: "RunState",
    runId,
    ...(opts.factoryId ? { factoryId: opts.factoryId } : {}),
    ...(resolved.projectId ? { projectId: resolved.projectId } : {}),
    ...(resolved.pipelineId ? { pipelineId: resolved.pipelineId } : {}),
    specId: spec.metadata.id,
    specPath: absSpecPath,
    configPath: absConfigPath,
    status: "running",
    currentStage: "intake",
    approved: Boolean(opts.approve),
    startedAt: now,
    updatedAt: now,
    targetRepo,
    baseBranch: spec.target.baseBranch ?? "",
    worktreeBranch,
    worktreePath,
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
      project: resolved.project,
      pipeline: resolved.pipeline,
    }
  );
}

export async function resumeRun(opts: ResumeRunOptions): Promise<RunReceipt> {
  const absConfigPath = path.resolve(opts.configPath);
  const configDir = path.dirname(absConfigPath);
  const config = loadFactoryConfig(absConfigPath, { homeDir: opts.homeDir });
  const runsDir = opts.runsDir ? path.resolve(opts.runsDir) : resolveRunsDir(config, configDir);
  const runDir = path.join(runsDir, opts.runId);
  const state = loadRunState(runDir);
  const projectsDir = opts.projectsDir ?? path.join(configDir, "projects");
  const pipelinesDir = opts.pipelinesDir ?? path.join(configDir, "pipelines");
  const resolved = resolveEffectiveWorkOrder(state.specPath, config, { projectsDir, pipelinesDir });
  const spec = resolved.spec;

  if (opts.factoryId && !state.factoryId) {
    state.factoryId = opts.factoryId;
  }
  if (resolved.projectId && !state.projectId) {
    state.projectId = resolved.projectId;
  }
  if (resolved.pipelineId && !state.pipelineId) {
    state.pipelineId = resolved.pipelineId;
  }
  if (opts.approve) {
    state.approved = true;
  }
  if (opts.reasoningEffort) {
    state.reasoningEffortOverride = opts.reasoningEffort;
  }
  state.status = "running";
  state.error = null;
  saveRunState(runDir, state);

  return executePipeline(state, spec, config, configDir, runDir, false, opts.onEvent, opts.signal, {
    homeDir: opts.homeDir,
    project: resolved.project,
    pipeline: resolved.pipeline,
  });
}
