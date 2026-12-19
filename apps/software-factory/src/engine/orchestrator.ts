import { activeOwner, sessionOwner, withSpecAdmission } from "../compositions/ownership.js";
import crypto from "node:crypto";
import { evaluateScope } from "../workspace/scope.js";
import { withTimeout } from "../exec/deadline.js";
import { checkoutRevision, inspectRevision, revisionRequest } from "../workspace/revision.js";
import { slugifyFactoryId } from "../kernel/registry.js";
import { waitingActions } from "../delivery/availability.js";
import { pinWorkflow } from "../delivery/workflows.js";
import { claimApproval, currentReceipt, isApprovalReplay, strictApproval } from "../state/authorization.js";
import { checkpointGuard, type DevelopmentGuard } from "../delivery/checkpoints.js";
import { candidateFiles } from "../delivery/candidate.js";
import { flowDigest } from "../compositions/definition.js";
import { matchesWaitingReceipt, preapproval, recordApprovalRequest, recordApprovalDecision, traceApproval } from "../delivery/approvals.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadContextSnippets, toSanitizedSpecView } from "../adapters/prompts.js";
import { createAdapter } from "../adapters/registry.js";
import type { AdapterRuntimeContext, AgentOutputChunk, BuildRequest, HarnessAdapter } from "../adapters/types.js";
import { adapterFailure } from "../adapters/trace.js";
import { reviewChange, reviewWithEvidence, requireReviewProof } from "./review-evidence.js";
import { InvalidReviewDecision, ReviewEvidenceError } from "../adapters/review.js";
import { freezeLegacyBeforeMutation } from "../trace/store.js";
import { claimTraceOwner, closeTraceWait, emitEngine, EngineTrace, waitSpanId } from "../trace/runtime.js";
import {
  loadFactoryConfig,
  resolveEffectiveReasoningEffort,
  resolveEffectiveWorkOrder,
} from "../config/loader.js";
import { executeDecisionGate } from "../decision/engine.js";
import { digest } from "../state/actions.js";
import { confirmExecutionNode, nodeDecisionSpanId, dependencyRuns, expiredBuildGrant, validBuildGrant, matchingResources, nodePolicyDigest, reserveResource } from "./execution-nodes.js";
import { consumeTurn, inspectTurn, sealTurn } from "./native-checkpoint.js";
import { AetherA2aAdapter } from "../adapters/aether-a2a-adapter.js";
import { LocalCliAdapter } from "../adapters/local-cli-adapter.js";
import { matchesExecution, nativeFeedback, needsNativeReconciliation, selectExecution } from "./execution.js";
import { effectiveRoles, runSnapshot } from "./snapshot.js";
import { resolveInputs } from "./inputs.js";
import { recallAdrs } from "../state/adr-store.js";
import {
  appendScopeLedger,
  hydrateContextBundle,
  recordRoleInvocation,
  syncRoleCooldown,
  updateScopeState,
  type ScopePathContext,
} from "../state/scoped-store.js";
import { GlobalPoolRuntime, providerModelKey } from "../runtime/pool-runtime.js";
import { resolveEngineDynamicRouting } from "../optimization/service.js";
import { hasReconciliationMarker } from "../runtime/recovery.js";
import { writeRunHeartbeat } from "../runtime/watchdog.js";
import {
  recordSideEffect,
  updateWorkspaceStatus,
  upsertWorkspaceRecord,
} from "../state/workspace-ledger.js";
import type {
  BuildOutcome,
  RevisionRequest,
  RevisionSubject,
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
  [checkpointGuard]?: DevelopmentGuard;
  [sessionOwner]?: string;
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
  previousRunId?: string;
  onEvent?: PipelineEventCallback;
  signal?: AbortSignal;
}

export interface ResumeRunOptions {
  [checkpointGuard]?: DevelopmentGuard;
  grantRef?: string;
  continuePlan?: boolean;
  comparedRunId?: string;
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

type Route = ReturnType<EngineTrace["route"]>;
type Attempt = ReturnType<EngineTrace["attempt"]>;

async function runWithProviderFallback<T extends { model?: string; approved?: boolean }>(
  targets: ResolvedRoleTarget[],
  startIndex: number,
  config: FactoryConfig,
  configDir: string,
  stageCtx: {
    riskLevel: WorkOrder["metadata"]["riskLevel"];
    stage: "plan" | "build" | "repair" | "review";
    round?: number;
    trace: EngineTrace;
    route?: Route;
    checkExecution: () => void;
    pool: GlobalPoolRuntime;
    scopeCtx: ScopePathContext;
    roleId: string;
    factoryId: string;
    runId: string;
    stepTimeoutSec: number;
    signal: AbortSignal;
  },
  fn: (
    target: ResolvedRoleTarget,
    execution: ExecutionTargetConfig,
    adapter: ReturnType<typeof createAdapter>,
    context: Attempt["context"] & { signal: AbortSignal }
  ) => Promise<T>,
  onStart: (providerId: string, model?: string, route?: Route) => Attempt,
  onStatus?: (target: ResolvedRoleTarget, execution: ExecutionTargetConfig, text: string) => void
): Promise<{
  result: T;
  providerId: string;
  target: ResolvedRoleTarget;
  execution: ExecutionTargetConfig;
  index: number;
  spanId: string;
}> {
  let lastError: unknown;
  let route = stageCtx.route;
  for (let i = startIndex; i < targets.length; i++) {
    stageCtx.checkExecution();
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
    const provider = config.providers[target.provider];
    const resolvedModel = execution.model ?? (provider && "model" in provider ? provider.model : undefined);
    const poolKey = providerModelKey(target.provider, resolvedModel);

    let isProbe = false;
    const avail = stageCtx.pool.isAvailable(poolKey);
    if (!avail.available) {
      const skipMsg = `Circuit breaker '${poolKey}' unavailable (${avail.reason ?? avail.state}${avail.cooldownUntil ? `, cooldownUntil=${avail.cooldownUntil}` : ""})`;
      lastError ??= new Error(skipMsg);
      onStatus?.(target, execution, `⏭ Skipping ${label}: ${skipMsg}`);
      continue;
    }
    if (avail.state === "open" || avail.state === "half_open") {
      const probe = stageCtx.pool.tryAcquireProbe(poolKey);
      if (!probe.acquired) {
        const skipMsg = `Circuit breaker '${poolKey}' probe unavailable (${probe.reason ?? probe.state})`;
        lastError ??= new Error(skipMsg);
        onStatus?.(target, execution, `⏭ Skipping ${label}: ${skipMsg}`);
        continue;
      }
      isProbe = true;
    }

    const leaseRes = stageCtx.pool.acquireLease({
      key: poolKey,
      factoryId: stageCtx.factoryId,
      runId: stageCtx.runId,
      isProbe,
      ttlMs: Math.max(120_000, stageCtx.stepTimeoutSec * 1000 + 15_000),
    });
    if (!leaseRes.acquired) {
      const capMsg =
        leaseRes.reason === "concurrency_limit_reached"
          ? `Pool capacity limit reached for '${poolKey}' (${leaseRes.activeCount}/${leaseRes.maxConcurrency})`
          : `Pool lease unavailable for '${poolKey}': ${leaseRes.reason}`;
      lastError = new Error(capMsg);
      onStatus?.(target, execution, `⏭ Skipping ${label}: ${capMsg}`);
      continue;
    }

    let attempt: Attempt | undefined;
    let sent = false;
    let result: T;
    try {
      attempt = onStart(target.provider, resolvedModel, route);
      onStatus?.(target, execution, `▶ Invoking ${label}...`);
      stageCtx.checkExecution();
      const adapter = createAdapter(target.provider, config, configDir);
      attempt.send();
      sent = true;
      const signal = withTimeout(stageCtx.signal, stageCtx.stepTimeoutSec * 1000);
      result = await fn(target, execution, adapter, { ...attempt.context, signal });
      signal.throwIfAborted();
      if (stageCtx.stage === "review" && typeof result.approved !== "boolean") throw new InvalidReviewDecision();
    } catch (err) {
      lastError = err;
      const failure = adapterFailure(err);
      const cancelled = stageCtx.signal.aborted ? stageCtx.signal.reason?.name !== "TimeoutError"
        : err instanceof Error && err.name === "AbortError";
      // An exception after dispatch is not proof that the task stopped or that
      // no writes occurred. Only the adapter can attest to a safe fallback.
      const retrySafe = !sent || failure?.retrySafe === true;
      const reason = cancelled ? "operator_cancelled" : stageCtx.signal.aborted ? "execution_deadline"
        : err instanceof Error && err.name === "TimeoutError" ? "provider_timeout" : failure?.reason ?? (sent ? "provider_unconfirmed" : "provider_unavailable");
      const spanId = attempt
        ? attempt.finish(cancelled ? "cancelled" : retrySafe ? "failed" : "unknown", reason, failure?.evidenceRefs)
        : "unstarted";
      if (!cancelled && !stageCtx.signal.aborted && !(err instanceof ReviewEvidenceError)) {
        const msg = err instanceof Error ? err.message : String(err);
        const circuit = stageCtx.pool.recordFailure(poolKey, msg);
        if (circuit.state === "open" || circuit.cooldownUntil) {
          syncRoleCooldown(stageCtx.scopeCtx, stageCtx.roleId, target.provider, resolvedModel, circuit.cooldownUntil, msg);
        }
      }
      stageCtx.checkExecution();
      if (cancelled) throw err;
      if (!retrySafe || targets[i + 1]) {
        route = stageCtx.trace.route(spanId, retrySafe || err instanceof ReviewEvidenceError ? reason : "effects_unconfirmed",
          retrySafe, [], failure?.evidenceRefs);
      }
      if (!retrySafe) throw err;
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
      continue;
    } finally {
      stageCtx.pool.releaseLease(leaseRes.lease.leaseId);
    }
    stageCtx.pool.recordSuccess(poolKey);
    syncRoleCooldown(stageCtx.scopeCtx, stageCtx.roleId, target.provider, resolvedModel, null, null);
    const rejected = result.approved === false;
    const spanId = "needsInput" in result && result.needsInput
      ? attempt.finish("blocked", "builder_input", undefined, result)
      : attempt.finish(rejected ? "rejected" : "passed", rejected ? "review_rejected" : undefined, undefined, result);
    return { result, providerId: target.provider, target, execution, index: i, spanId };
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(lastError ? String(lastError) : `No available provider targets for role '${stageCtx.roleId}'`);
}

function createOutputForwarder(
  emit: (type: FactoryEventType, payload: Record<string, unknown>) => void,
  logsDir: string,
  onFlush?: (chunk: AgentOutputChunk, totalBytesOut: number) => void
): { push: (chunk: AgentOutputChunk) => void; flush: () => void } {
  const streamLogFile = path.join(logsDir, "agent-stream.log");
  let pendingKey = "";
  let pendingChunk: AgentOutputChunk | null = null;
  let timer: NodeJS.Timeout | null = null;
  let totalBytesOut = 0;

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
    totalBytesOut += Buffer.byteLength(text, "utf8");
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
      onFlush?.(chunk, totalBytesOut);
    } catch {
      // Never fail pipeline on heartbeat callback
    }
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

export function checkDependencies(
  runDir: string, state: RunState, config: FactoryConfig, projectsDir?: string, pipelinesDir?: string
) {
  return dependencyRuns(runDir, state, upstream => {
    try {
      if (state.checkpoint && (upstream.checkpoint?.cycleId !== state.checkpoint.cycleId ||
          upstream.checkpoint.requestId !== state.checkpoint.requestId ||
          upstream.checkpoint.subjectDigest !== state.checkpoint.subjectDigest)) return false;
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

function verifyDevelopment(state: RunState, config: FactoryConfig, guard?: DevelopmentGuard) {
  if (!config.runtime.approvalMode && !state.checkpoint) return;
  const { factoryId, projectId, requirementId, specId, specPath, runId, baseSha } = state;
  if (!guard || !factoryId || !projectId || !requirementId || !config.runtime.approvalMode) {
    throw new Error("Development checkpoint requires the registered host and work order.");
  }
  const current = guard({ factoryId, projectId, requirementId, specId, runId, specPath, baseSha });
  if (state.checkpoint && flowDigest(current) !== flowDigest(state.checkpoint)) throw new Error("Development checkpoint changed.");
  state.checkpoint = current;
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
    guard?: DevelopmentGuard;
    resumedFrom?: string;
    restored?: Awaited<ReturnType<typeof inspectTurn>>;
    recoveredLease?: ReturnType<typeof reserveResource>;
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
  const trace = new EngineTrace(runDir, runtimeMeta?.resumedFrom);
  const trackInvocation = (nodeId: string) => (providerId: string, model?: string, route?: Route) => {
    const node = state.nodes!.find(n => n.nodeId === nodeId)!;
    node.assignedProvider = providerId;
    node.invocationCount = (node.invocationCount ?? 0) + 1;
    saveRunState(runDir, state);
    return trace.attempt(nodeId, node.roleId, node.invocationCount, providerId, model, route);
  };

  const emit = (type: FactoryEventType, payload: Record<string, unknown> = {}) => {
    try {
      onEvent?.(type, payload);
    } catch {
      // Never allow observer errors to break pipeline execution
    }
  };
  const resource = spec.executionNodes?.find(n => n.kind === "resource");
  let lease = runtimeMeta?.recoveredLease;
  const assertFresh = (inputDigest: string, versions: Record<string, string>) => {
    const freshConfig = loadFactoryConfig(state.configPath, { homeDir: runtimeMeta?.homeDir });
    const fresh = resolveEffectiveWorkOrder(state.specPath, freshConfig, {
      projectsDir: runtimeMeta?.projectsDir, pipelinesDir: runtimeMeta?.pipelinesDir,
    });
    const latest = resolveInputs(fresh.spec, fresh.project);
    verifyDevelopment(state, freshConfig, runtimeMeta?.guard);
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
  const budgetEnd = Date.parse(state.startedAt) + (state.waitingMs ?? 0) + maxMinutes * 60_000;
  const deadline = Math.min(budgetEnd,
    spec.limits?.deadlineAt ? Date.parse(spec.limits.deadlineAt) : Infinity,
    (state.approved || state.operatorActions?.includes("approve")) && spec.governance?.approvalExpiresAt ? Date.parse(spec.governance.approvalExpiresAt) : Infinity);
  const executionSignal = withTimeout(signal, deadline - Date.now());
  const checkExecution = () => {
    if (signal?.aborted) {
      const err = new Error("Session cancelled by operator");
      err.name = "AbortError";
      throw err;
    }
    assertTimeLimits(spec, state.approved || Boolean(state.operatorActions?.includes("approve")));
    if (!Number.isFinite(deadline) || Date.now() >= budgetEnd || executionSignal.aborted) {
      throw new Error(`Exceeded maxTotalMinutes budget (${maxMinutes}m)`);
    }
  };
  const logsDir = path.join(runDir, "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const pool = new GlobalPoolRuntime({ homeDir: effectiveHomeDir });
  const touchHeartbeat = (stage: string, nodeId?: string, bytesOut?: number) => {
    try {
      if (fs.existsSync(runDir)) {
        writeRunHeartbeat(runDir, {
          stage,
          ...(nodeId ? { nodeId } : {}),
          pid: process.pid,
          ...(bytesOut !== undefined ? { bytesOut } : {}),
        });
      }
    } catch {
      // Heartbeat updates must never interrupt pipeline execution
    }
  };
  const outputForwarder = createOutputForwarder(emit, logsDir, (chunk, bytesOut) => {
    touchHeartbeat(chunk.stage, undefined, bytesOut);
  });

  const holdoutBaseDir = path.resolve(configDir, "holdout");
  const ledgerPath = resolveLedgerPath(config, configDir);
  const gitCtx = {
    silentExecMode: config.runtime.silentExecMode,
    pythonwPath: config.runtime.pythonwPath,
  };

  const revision = state.revision;
  let checkout: Awaited<ReturnType<typeof checkoutRevision>> | undefined;
  let subject: RevisionSubject | undefined;
  const maxRepairRounds = spec.limits?.maxRepairRounds ?? config.defaults.maxRepairRounds;
  const escalateAfterSameCause =
    spec.limits?.escalateAfterSameCause ?? config.defaults.escalateAfterSameCause;
  const stepTimeoutSec = spec.limits?.stepTimeoutSec ?? config.defaults.stepTimeoutSec;

  const prerequisites: string[] = [];
  const finish = (receipt: RunReceipt) => {
    trace.receipt(receipt);
    return receipt;
  };
  const pause = (reason: RunWait["reason"], gaps: RunWait["gaps"] = [], nodeId?: string) => {
    checkExecution();
    state.status = gaps.length ? "waiting_inputs" : "paused_for_approval";
    state.approved = false;
    if (reason === "dry_run_plan_only") delete state.previewPending;
    state.wait = { reason, nodeId, gaps, since: new Date().toISOString() };
    if (state.status === "paused_for_approval" &&
        (state.approvalProvenance === "strict" || state.executionNodes?.length || reason === "decision_gate_escalation" || state.approvalHistory?.length)) {
      state.wait.approvalId = crypto.randomUUID();
    }
    state.inputDigest = runSnapshot(state, spec, config, runtimeMeta?.pipeline);
    state.inputVersions = resolveInputs(spec, runtimeMeta?.project).versions;
    const receipt = writeRunReceipt(runDir, state, spec, [], [], ledgerPath);
    if (state.status === "paused_for_approval") recordApprovalRequest(state, receipt, spec);
    saveRunState(runDir, state);
    const waitId = trace.wait(state.wait, prerequisites);
    if (state.status === "paused_for_approval") traceApproval(runDir, state, "pending", waitId);
    finish(receipt);
    emit("session.paused", { reason, nodeId, approvalId: state.wait.approvalId, nextStage: state.currentStage, gaps });
    return receipt;
  };

  const native = !revision && state.execution?.effective === "native";
  const restored = runtimeMeta?.restored;
  const nativeScope = { homeDir: effectiveHomeDir, runDir, state, config };
  const plannerRole = spec.pipeline?.roles?.planner ?? "planner";
  const builderRole = spec.pipeline?.roles?.builder ?? "builder";
  const reviewerRole = spec.pipeline?.roles?.reviewer ?? "reviewer";

  let changedFiles: string[] = [];
  let scopeViolations: string[] = [];

  try {
    if (restored) {
      assertFresh(state.inputDigest!, state.inputVersions!);
      await restored.recheck();
      checkExecution();
    }
    if (!revision && !dryRunPlanOnly && spec.metadata.riskLevel !== "red" && spec.pipeline?.stages && !spec.pipeline.stages.includes("build")) {
      throw new Error("Pipeline excludes build. Use verify-revision with two pinned commits.");
    }
    const { plannerDef, builderDef, reviewerDef } = effectiveRoles(state, spec, config);
    const plannerTargets = plannerDef.targets;
    let builderTargets = builderDef.targets;
    const reviewerTargets = reviewerDef.targets;
    const specView = toSanitizedSpecView(spec);

    const selectDynamicTargets = (opts: {
      roleId: string;
      stage: "plan" | "build" | "repair" | "review";
      nodeId: string;
      targets: ResolvedRoleTarget[];
    }): ResolvedRoleTarget[] => {
      const routed = resolveEngineDynamicRouting({
        homeDir: effectiveHomeDir,
        runsDir: path.dirname(runDir),
        currentRunId: state.runId,
        roleId: opts.roleId,
        taskType: state.pipelineId ?? "default",
        targets: opts.targets,
        poolSnapshot: pool.getSnapshot(),
        config,
      });
      if (!routed.result || !routed.policyId || !routed.policyMode) {
        return routed.effectiveTargets;
      }
      const eventType =
        routed.policyMode === "shadow" || routed.result.readinessBlocked
          ? "routing.shadow"
          : "routing.active";
      const reason = routed.result.readinessBlocked
        ? "cold_start_blocked"
        : routed.policyMode === "shadow"
          ? (routed.result.shadowDiff.wouldChange ? "shadow_would_change" : "shadow_unchanged")
          : (routed.result.changed ? "active_reordered" : "active_unchanged");
      const routingPayload = {
        policyId: routed.policyId,
        mode: routed.policyMode,
        role: opts.roleId,
        stage: opts.stage,
        nodeId: opts.nodeId,
        taskType: routed.result.taskType,
        changed: routed.result.changed,
        readinessBlocked: routed.result.readinessBlocked,
        fallbackReason: routed.result.fallbackReason,
        shadowDiff: routed.result.shadowDiff,
        scores: routed.result.scores,
        excluded: routed.result.excluded.map((e) => ({ key: e.key, reason: e.reason })),
        recordedAt: new Date().toISOString(),
      };
      writeJsonAtomic(path.join(runDir, "decisions", `routing-${opts.nodeId}.json`), routingPayload);
      trace.emit({
        kind: "decision",
        type: eventType,
        spanId: `decision:routing:${opts.nodeId}`,
        parentSpanId: `stage:${opts.nodeId}`,
        stage: opts.stage,
        nodeId: opts.nodeId,
        role: opts.roleId,
        status: "confirmed",
        reason,
        outputDigest: digest(routed.result.shadowDiff),
        evidenceRefs: [
          `policy:${routed.policyId}`,
          `recommended:${routed.result.shadowDiff.recommendedOrder.join(",")}`,
        ],
      });
      emit(eventType, {
        stage: opts.stage,
        nodeId: opts.nodeId,
        role: opts.roleId,
        policyId: routed.policyId,
        mode: routed.policyMode,
        changed: routed.result.changed,
        readinessBlocked: routed.result.readinessBlocked,
        wouldChange: routed.result.shadowDiff.wouldChange,
        originalOrder: routed.result.shadowDiff.originalOrder,
        recommendedOrder: routed.result.shadowDiff.recommendedOrder,
      });
      return routed.effectiveTargets;
    };

    // Stage 1: INTAKE
    if (state.currentStage === "intake") {
      trace.startStage("intake", "intake");
      touchHeartbeat("intake", "intake");
      checkExecution();
      upsertNodeState(state, { nodeId: "intake", stage: "intake", kind: "shell", status: "running" });
      emit("stage.changed", { stage: "intake", status: state.status });
      if (!revision) {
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
      }

      // Red Gate: physical hard-block BEFORE planning/building side effects
      if (spec.metadata.riskLevel === "red") {
        upsertNodeState(state, { nodeId: "intake", stage: "intake", kind: "shell", status: "failed", error: "blocked_red_gate" });
        state.status = "blocked_red_gate";
        trace.emit({ kind: "gate", type: "gate.blocked", spanId: "gate:red", parentSpanId: "stage:intake",
          status: "blocked", reason: state.status });
        trace.finishStage("blocked", state.status);
        state.currentStage = "gate";
        saveRunState(runDir, state);
        const receipt = finish(writeRunReceipt(runDir, state, spec, [], [], ledgerPath));
        emit("session.failed", { status: state.status, reason: "blocked_red_gate" });
        return receipt;
      }
      upsertNodeState(state, { nodeId: "intake", stage: "intake", kind: "shell", status: "passed" });

      if (revision) {
        subject = await inspectRevision(state.targetRepo, revision, executionSignal);
        revision.changeDigest = subject.changeDigest;
        changedFiles = subject.changedFiles;
      }
      state.baseSha = await resolveBase(state.targetRepo, state.baseBranch, gitCtx);
      // Optional Fast DecisionGate at intake (stateless semantic routing / triage without launching any heavy Agent)
      const intakeGate =
        runtimeMeta?.pipeline?.decisionGates?.intake ?? config.decisionGates?.intake;
      if (intakeGate && config.decisionUnits && Object.keys(config.decisionUnits).length > 0) {
        trace.intakeDecision("running");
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
        trace.intakeDecision(decisionRes.needsReview ? "review" : decisionRes.status === "error" ? "failed" : "passed",
          decisionRes.status, decisionRes.elapsedMs, digest(decisionRes), decisionRes.knownCostUsd ?? undefined);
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
          prerequisites.push("decision:intake");
          trace.finishStage("review", "decision_gate_escalation");
          return pause("decision_gate_escalation");
        }
      }

      state.currentStage = "plan";
      saveRunState(runDir, state);
      trace.finishStage("passed");
      touchHeartbeat("intake", "intake");
    }

    if (revision && !subject) {
      subject = await inspectRevision(state.targetRepo, revision, executionSignal);
      if (subject.changeDigest !== revision.changeDigest) throw new Error("Verification subject changed");
      changedFiles = subject.changedFiles;
    }
    if (!dryRunPlanOnly) {
      const deps = checkDependencies(runDir, state, config, runtimeMeta?.projectsDir, runtimeMeta?.pipelinesDir);
      for (const node of state.executionNodes ?? []) {
        if (node.kind !== "work_order") continue;
        const spanId = "dependency:" + digest([node.id, runtimeMeta?.resumedFrom]).slice(0, 24);
        const missing = deps.missing.includes(node.specId);
        trace.emit({ kind: "check", type: "dependency.checked", spanId, parentSpanId: "run",
          status: missing ? "blocked" : "passed", reason: "work_order",
          nodeId: node.id, relatedRunId: deps.runs?.[node.specId] });
        prerequisites.push(spanId);
      }
      if (deps.missing.length) return pause("dependencies", [{ owner: "work_order", inputs: deps.missing }]);
      state.dependencyRuns = deps.runs;
    }

    if (native) {
      if (spec.executionNodes?.some(n => n.decisionGate && (n.kind === "approval" || n.kind === "work_order"))) {
        throw new Error("Native execution cannot supply a plan to the configured decision gate. Use managed execution.");
      }
      builderTargets = builderTargets.filter(target =>
        createAdapter(target.provider, config, configDir).harness?.capabilities().submitGoal === true);
      if (!builderTargets.length) {
        throw new Error("Native execution requires a builder with submitGoal capability.");
      }
      if (state.currentStage === "plan") {
        state.warnings.push("Native execution delegates planning and implementation together. No separate plan is available.");
        state.currentStage = "build";
        if (dryRunPlanOnly) return pause("dry_run_plan_only");
      }
    }

    // Stage 2: PLAN
    if (state.currentStage === "plan" && subject) {
      // A deterministic verification plan avoids dispatching a planner in the mutable source repository.
      trace.startStage("plan", "plan", prerequisites);
      state.plan = {
        summary: `Read-only verification of ${subject.baseSha}..${subject.headSha}`,
        steps: ["Check the pinned diff and scope", "Run required checks", "Independent review"],
        plannedFiles: changedFiles, risks: [], providerId: "factory", createdAt: new Date().toISOString(),
      };
      writeJsonAtomic(path.join(runDir, "plan.json"), state.plan);
      upsertNodeState(state, { nodeId: "plan", stage: "plan", kind: "shell", status: "passed" });
      trace.finishStage("passed", "revision_pinned", ["change:" + subject.changeDigest]);
      state.currentStage = "verify";
      saveRunState(runDir, state);
    } else if (state.currentStage === "plan") {
      trace.startStage("plan", "plan", prerequisites);
      touchHeartbeat("plan", "plan");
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
      const activePlannerTargets = selectDynamicTargets({
        roleId: plannerRole,
        stage: "plan",
        nodeId: "plan",
        targets: plannerTargets,
      });
      const planned = await runWithProviderFallback<ExecutionPlan>(
        activePlannerTargets,
        0,
        config,
        configDir,
        {
          riskLevel: spec.metadata.riskLevel,
          stage: "plan",
          trace,
          checkExecution,
          pool,
          scopeCtx,
          roleId: plannerRole,
          factoryId,
          runId: state.runId,
          stepTimeoutSec,
          signal: executionSignal,
        },
        (target, execution, adapter, context) =>
          adapter.plan({
            providerId: target.provider,
            execution,
            role: plannerDef.roleContext,
            specView,
            contextSnippets,
            runtime: { ...runtimeCtx, ...context },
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

      trace.finishStage("passed", undefined, ["plan:" + digest(state.plan)]);
      touchHeartbeat("plan", "plan");
      state.currentStage = "build";
      if (dryRunPlanOnly) return pause("dry_run_plan_only");
    }

    checkExecution();
    const { versions, gaps } = resolveInputs(spec, runtimeMeta?.project);
    const beforeDispatch = () => {
      checkExecution();
      if (state.checkpoint) assertFresh(state.inputDigest!, versions);
    };
    if (gaps.length) return pause("external_inputs", gaps);
    if (revision && spec.gates.holdout?.some(h => h.type === "aap-recipe")) {
      throw new Error("Read-only isolation unavailable for AAP recipes. Required checks cannot be skipped.");
    }
    if (!runtimeMeta?.verifierReady && !await hasVerifierCapabilities(spec, holdoutBaseDir, gitCtx,
      { runDir, parentSpanId: "run", nodeId: "verifier" })) {
      return pause("verifier_environment", [{ owner: "environment", inputs: ["aap recipe run"] }]);
    }
    const renewExpiredGrant = () => {
      const grant = expiredBuildGrant(state, runDir);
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
      }, { runDir, parentSpanId: "run", nodeId: node.id, attempt: 1, links: [...prerequisites] });
      prerequisites.push(nodeDecisionSpanId(node.id, 1));
      state.confirmations[node.id] = confirmation;
      (state.executionTimings ??= {})[node.id] = { startedAt, finishedAt: new Date().toISOString() };
      checkExecution();
      if (confirmation.status !== "confirmed") return pause("node_review", [], node.id);
    }
    if (spec.metadata.riskLevel === "yellow" && !state.approved && !state.checkpoint) return pause("yellow_gate_approval");
    if (resource) {
      const startedAt = new Date().toISOString();
      lease ??= reserveResource(effectiveHomeDir, matchingResources(config, resource.capabilities));
      if (!lease) return resourceGap();
      state.resourceId = lease.id;
      (state.executionTimings ??= {})[resource.id] = { startedAt, finishedAt: new Date().toISOString() };
      (state.confirmations ??= {})[resource.id] = { status: "confirmed", source: "evidence" };
      const spanId = "resource:lease:" + (runtimeMeta?.resumedFrom ?? "initial");
      trace.emit({ kind: "check", type: "resource.reserved", spanId, parentSpanId: "run",
        status: "confirmed", nodeId: resource.id, evidenceRefs: ["resource:" + digest(lease.id)] });
      prerequisites.push(spanId);
    }
    if (spec.metadata.riskLevel === "yellow" && state.approved && !state.operatorActions?.length) {
      state.operatorActions = ["approve"];
      (state.approvalHistory ??= []).push(preapproval(state));
      trace.emit({ kind: "approval", type: "approval.preapproved", spanId: "approval:initial",
        parentSpanId: "run", status: "confirmed", reason: "yellow_gate_approval" });
      prerequisites.push("approval:initial");
    }
    checkExecution();
    if (!restored && fs.existsSync(state.worktreePath)) throw new Error("Worktree path already exists");
    if (await resolveBase(state.targetRepo, state.baseBranch, gitCtx) !== state.baseSha) {
      throw new Error("Git base changed before build. Replan as a new run.");
    }
    state.inputVersions = versions;
    state.inputDigest = runSnapshot(state, spec, config, runtimeMeta?.pipeline);
    assertFresh(state.inputDigest, versions);
    const expiredBeforeBuild = renewExpiredGrant();
    if (expiredBeforeBuild) return expiredBeforeBuild;
    saveRunState(runDir, state);
    const workspaceSpan = trace.startStage(restored ? "workspace-resumed-" + restored.phase + "-" + state.repairRound : "workspace", revision ? "verify" : "build", prerequisites);
    if (subject) {
      checkout = await checkoutRevision(state.targetRepo, state.worktreePath, subject, executionSignal);
    } else if (!restored) {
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
        ownerRoles: native ? [builderRole] : [plannerRole, builderRole],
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
    }
    trace.finishStage("passed", "workspace_ready");

    const worktreeRuntime: AdapterRuntimeContext = {
      readOnlyScratch: checkout?.scratch,
      runId: state.runId,
      runDir,
      logsDir,
      worktreePath: state.worktreePath,
      silentExecMode: config.runtime.silentExecMode,
      pythonwPath: config.runtime.pythonwPath,
      onOutput: outputForwarder.push,
    };

    // BuildRequest and ReviewRequest require a plan. Keep this compatibility
    // value local to the adapters, never persist it as evidence for approval.
    const adapterPlan: ExecutionPlan = native ? {
      summary: "Planning delegated to the native harness", steps: [], plannedFiles: [], risks: [],
      providerId: "native", createdAt: state.startedAt,
    } : state.plan!;

    let repairFeedback: string | undefined;
    let continuation: { target: ResolvedRoleTarget; harness: HarnessAdapter } | undefined;
    let repairRoute: Route | undefined;
    let activeBuilderTargets = builderTargets;
    let builderTargetsResolved = false;
    let bindingDigest = restored?.phase === "patch" ? undefined : restored?.session.bindingDigest;
    let pendingVerification = restored?.phase === "verify" ? restored.span : undefined;
    if (restored?.phase === "patch") {
      const provider = config.providers[restored.providerId];
      if (!native || provider?.kind !== "aether-a2a" || !state.nativeAttempt ||
          !builderTargets.some(t => t.provider === restored.providerId)) throw new Error("Original Hub unavailable");
      assertFresh(state.inputDigest, versions);
      checkExecution();
      if (expiredBuildGrant(state, runDir) || (await getChangedFiles(state.worktreePath, gitCtx)).length ||
          await resolveBase(state.worktreePath, "HEAD", gitCtx) !== state.baseSha) {
        throw new Error("Native patch approval or workspace changed");
      }
      await restored.recheck();
      assertFresh(state.inputDigest, versions);
      checkExecution();
      if (expiredBuildGrant(state, runDir)) throw new Error("Approval expired");
      // Reuse the historical agent span. No dispatch, fallback, or model request.
      const providerId = restored.providerId;
      const adapter = new AetherA2aAdapter(providerId, provider, config.aetherHub);
      const result = adapter.applyPatch({
        providerId, specView, role: builderDef.roleContext, round: 1, plan: adapterPlan, contextSnippets: [],
        runtime: { ...worktreeRuntime, traceSpanId: restored.span, traceNodeId: "build" },
      }, restored.text, Date.now());
      const evidenceRefs = ["result:" + restored.response];
      emitEngine(runDir, { kind: "tool", type: "tool.completed", spanId: restored.tool,
        parentSpanId: restored.span, status: "passed", evidenceRefs, reason: "hub_readback" });
      emitEngine(runDir, { kind: "agent", type: "agent.passed", spanId: restored.span,
        status: "passed", evidenceRefs, reason: "hub_readback" });
      emitEngine(runDir, { kind: "stage", type: "stage.passed", spanId: "stage:build",
        status: "passed", evidenceRefs: ["result:" + digest(result)], reason: "hub_readback" });
      state.nativeAttempt.state = "completed";
      state.providersUsed.push(providerId);
      upsertNodeState(state, { nodeId: "build", stage: "build", kind: "agent", status: "passed", assignedProvider: providerId });
      saveRunState(runDir, state);
      pendingVerification = restored.span;
    } else if (restored) {
      const target = builderTargets.find(t => digest(t) === digest(restored.target));
      const provider = target && config.providers[target.provider];
      if (!native || !target || provider?.kind !== "local-cli" || !provider.claudeNativeSession) {
        throw new Error("Original native provider is unavailable");
      }
      continuation = { target, harness: new LocalCliAdapter(target.provider, provider, restored.session).harness };
      activeBuilderTargets = [target];
      builderTargetsResolved = true;
      if (restored.phase === "repair") {
        repairFeedback = nativeFeedback(state.lastChecks, state.lastReview?.approved === false && state.lastChecks.every(c => c.passed));
      }
    }
    const checkpoint = async (phase: "verify" | "repair", span: string) => {
      if (!continuation || !bindingDigest || !runtimeMeta?.homeDir) return;
      try {
        await sealTurn(nativeScope, { phase, span, bindingDigest, target: continuation.target });
      } catch {
        // No durable transcript or unsupported workspace. In-process operation
        // is still valid, but an interruption must go to reconciliation.
        state.warnings.push("Native checkpoint unavailable. Interrupted work requires reconciliation.");
        return;
      }
      saveRunState(runDir, state);
      emit("native.checkpoint", { phase, round: state.nativeAttempt?.round });
      checkExecution();
      consumeTurn(nativeScope);
      saveRunState(runDir, state);
    };

    const failScope = () => {
      trace.gateStatus("blocked", "scope_violation");
      state.status = "failed_scope_violation";
      state.currentStage = "gate";
      saveRunState(runDir, state);
      const receipt = finish(writeRunReceipt(runDir, state, spec, changedFiles, scopeViolations, ledgerPath));
      emit("session.failed", { status: state.status, scopeViolations });
      return receipt;
    };

    const buildRound = async (roundNumber: number) => {
      const buildNodeId = state.repairRound === 0 ? "build" : `repair-${roundNumber}`;
      state.currentStage = state.repairRound === 0 ? "build" : "repair";
      trace.startStage(buildNodeId, state.currentStage);
      touchHeartbeat(state.currentStage, buildNodeId);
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
      if (!builderTargetsResolved) {
        activeBuilderTargets = selectDynamicTargets({
          roleId: builderRole,
          stage: state.currentStage as "build" | "repair",
          nodeId: buildNodeId,
          targets: builderTargets,
        });
        builderTargetsResolved = true;
      }
      const startBuilderIdx = Math.min(state.builderRouteIndex, activeBuilderTargets.length - 1);
      const buildAttemptNum = ++roleAttemptCounter;
      const built = await runWithProviderFallback<BuildOutcome>(
        activeBuilderTargets,
        startBuilderIdx,
        config,
        configDir,
        {
          riskLevel: spec.metadata.riskLevel,
          stage: state.repairRound === 0 ? "build" : "repair",
          round: roundNumber,
          trace,
          checkExecution: beforeDispatch,
          route: repairRoute,
          pool,
          scopeCtx,
          roleId: builderRole,
          factoryId,
          runId: state.runId,
          stepTimeoutSec,
          signal: executionSignal,
        },
        async (target, execution, adapter, context) => {
          const request: BuildRequest = {
            providerId: target.provider,
            execution,
            role: builderDef.roleContext,
            specView,
            plan: adapterPlan,
            round: roundNumber,
            contextSnippets,
            repairFeedback,
            runtime: { ...worktreeRuntime, ...context },
          };
          if (!native) return adapter.build(request);
          request.runtime.onNativeStatus = ({ state: status, taskId, sessionDigest, bindingDigest: owner }) => {
            bindingDigest = owner;
            state.nativeAttempt = {
              providerId: target.provider, round: roundNumber, state: status,
              ...(taskId && /^task:[a-f0-9]{64}$/.test(taskId) ? { taskRef: taskId } : {}),
              ...(sessionDigest && /^[a-f0-9]{64}$/.test(sessionDigest) ? { sessionDigest } : {}),
            };
            saveRunState(runDir, state);
          };
          if (state.repairRound) {
            if (!continuation?.harness.feedback || target !== continuation.target) {
              throw new Error("Original native session unavailable. Do not redispatch.");
            }
            assertFresh(state.inputDigest!, versions);
            if (restored && restored.phase !== "patch" && roundNumber === restored.session.nextRound) {
              await restored.recheck();
              assertFresh(state.inputDigest!, versions);
              checkExecution();
            }
            if (expiredBuildGrant(state, runDir)) throw new Error("Approval expired");
            return continuation.harness.feedback(request);
          }
          // A proven pre-dispatch failure may route to a different, one-shot provider.
          delete state.nativeAttempt;
          const harness = adapter.harness;
          if (!harness?.capabilities().submitGoal) throw new Error("Native builder lost submitGoal capability");
          continuation = harness.feedback && harness.capabilities().feedback ? { target, harness } : undefined;
          return harness.submitGoal(request);
        },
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
      if (!built.result.needsInput) recordRoleInvocation(scopeCtx, {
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
      const buildNode = upsertNodeState(state, {
        nodeId: buildNodeId,
        stage: state.currentStage,
        kind: "agent",
        roleId: builderRole,
        status: built.result.needsInput ? "running" : built.index > startBuilderIdx ? "degraded_passed" : "passed",
        assignedProvider: built.providerId,
        assignedModel: built.execution.model ?? built.result.model,
        assignedEffort: built.execution.reasoningEffort ?? built.result.reasoningEffort,
        worktreeId: workspaceId,
        attempt: {
          attempt: buildAttemptNum,
          providerId: built.providerId,
          model: built.execution.model ?? built.result.model,
          reasoningEffort: built.execution.reasoningEffort ?? built.result.reasoningEffort,
          status: built.result.needsInput ? "review" : "passed",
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
      if (built.result.needsInput) {
        changedFiles = await getChangedFiles(state.worktreePath, gitCtx);
        if (changedFiles.length || await resolveBase(state.worktreePath, "HEAD", gitCtx) !== state.baseSha) {
          const { writeDirs, denyDirs } = builderDef.roleContext.capabilities;
          scopeViolations = evaluateScope(changedFiles, spec.scope.allowedPaths, spec.scope.forbiddenPaths ?? [],
            writeDirs, denyDirs).violations.map(v => `${v.path} (${v.reason})`);
          if (scopeViolations.length) {
            buildNode.status = "failed";
            trace.finishStage("failed", "scope_violation");
            return failScope();
          }
          throw new Error("Builder requested input after changes. Inspect the worktree before a new run.");
        }
        trace.finishStage("blocked", "builder_input", ["result:" + digest(built.result)]);
        buildNode.status = "waiting_inputs";
        return pause("builder_input", [{ owner: "human", inputs: ["See builder result for missing decision"] }], buildNodeId);
      }
      trace.finishStage("passed", undefined, ["result:" + digest(built.result)]);
      touchHeartbeat(state.currentStage, buildNodeId);
      await checkpoint("verify", built.spanId);
      return built.spanId;
    };

    // Stages 3-5: BUILD -> VERIFY -> REPAIR loop
    while (true) {
      checkExecution();

      if (state.repairRound) assertFresh(state.inputDigest, versions);
      const roundNumber = state.repairRound + 1;
      const candidateSpan = revision ? workspaceSpan : pendingVerification ?? await buildRound(roundNumber);
      pendingVerification = undefined;
      if (typeof candidateSpan !== "string") return candidateSpan;
      checkExecution();
      state.currentStage = "verify";
      const verifyNodeId = `verify-r${roundNumber}`;
      const verificationSpan = trace.startStage(verifyNodeId, "verify", [candidateSpan]);
      touchHeartbeat("verify", verifyNodeId);
      trace.waitForChecks(roundNumber, verificationSpan);
      const verifyNode = upsertNodeState(state, { nodeId: verifyNodeId, stage: "verify", kind: "shell", status: "running" });
      saveRunState(runDir, state);
      emit("stage.changed", { stage: "verify", round: roundNumber });

      if (resource || state.checkpoint) assertFresh(state.inputDigest, versions);
      const reviewEnabled = spec.gates.review?.enabled !== false;
      const verifiedCandidate = state.checkpoint
        ? flowDigest(candidateFiles(state.worktreePath, await getChangedFiles(state.worktreePath, gitCtx), state.baseSha!))
        : undefined;
      const verification = await runVerificationSuite({
        captureChange: reviewEnabled && !revision
          ? async files => reviewChange(state, files, specView, reviewerDef.roleContext) : undefined,
        revision: subject && checkout ? { ...subject, scratch: checkout.scratch } : undefined,
        onEvidence: ref => { verifyNode.verificationRef = ref; },
        trace: { runDir, parentSpanId: verificationSpan, nodeId: verifyNodeId, attempt: roundNumber,
          links: [candidateSpan], onActivity: () => touchHeartbeat("verify", verifyNodeId) },
        spec,
        runId: state.runId,
        worktreePath: state.worktreePath,
        holdoutBaseDir,
        logsDir,
        defaultTimeoutSec: stepTimeoutSec,
        signal: executionSignal,
        inputVersions: versions,
        resourceId: state.resourceId,
        checkExecution: beforeDispatch,
        silentExecMode: config.runtime.silentExecMode,
        pythonwPath: config.runtime.pythonwPath,
        roleWriteDirs: builderDef.roleContext.capabilities.writeDirs,
        roleDenyDirs: builderDef.roleContext.capabilities.denyDirs,
      });

      await checkout?.assertClean();
      trace.linkGate(verification.traceLinks ?? []);
      trace.finishStage(verification.allPassed && verification.scopePassed ? "passed" : "failed",
        !verification.scopePassed ? "scope_violation" : !verification.allPassed ? "checks_failed" : undefined,
        ["checks:" + digest(verification.checks)]);
      state.lastChecks = verification.checks;
      upsertNodeState(state, { nodeId: verifyNodeId, stage: "verify", kind: "shell",
        status: verification.allPassed && verification.scopePassed ? "passed" : "failed" });
      changedFiles = verification.changedFiles;
      scopeViolations = verification.scopeViolations;
      touchHeartbeat("verify", verifyNodeId);
      emit("check.completed", {
        round: roundNumber,
        allPassed: verification.allPassed,
        scopePassed: verification.scopePassed,
        passedCount: verification.checks.filter((c) => c.passed).length,
        totalCount: verification.checks.length,
      });

      // Hard-stop on scope violation (defense in depth)
      if (!verification.scopePassed) return failScope();

      checkExecution();
      let reviewApproved = true;
      let reviewFeedback = "";

      // Independent Read-Only Review when deterministic & holdout checks pass
      const requireApprove = spec.gates.review?.requireApprove !== false;

      if (verification.allPassed && reviewEnabled) {
        const reviewNodeId = `review-r${roundNumber}`;
        trace.startStage(reviewNodeId, "review");
        touchHeartbeat("verify", reviewNodeId);
        upsertNodeState(state, {
          nodeId: reviewNodeId,
          stage: "verify",
          kind: "agent",
          roleId: reviewerRole,
          status: "running",
          worktreeId: workspaceId,
        });
        if (!revision) updateWorkspaceStatus(configDir, workspaceId, { ownerRole: reviewerRole });
        state.lastReview = null;
        delete state.reviewProof;
        const reviewAttemptNum = ++roleAttemptCounter;
        const activeReviewerTargets = selectDynamicTargets({
          roleId: reviewerRole,
          stage: "review",
          nodeId: reviewNodeId,
          targets: reviewerTargets,
        });
        const allowedReviewers = revision
          ? activeReviewerTargets.filter(t => config.providers[t.provider]?.kind !== "aether-a2a")
          : activeReviewerTargets;
        if (!allowedReviewers.length) throw new Error("No independent reviewer with read-only execution available");
        const reviewed = await runWithProviderFallback<ReviewOutcome>(
          allowedReviewers,
          0,
          config,
          configDir,
          {
            riskLevel: spec.metadata.riskLevel,
            stage: "review",
            round: roundNumber,
            trace,
            checkExecution: beforeDispatch,
            pool,
            scopeCtx,
            roleId: reviewerRole,
            factoryId,
            runId: state.runId,
            stepTimeoutSec,
            signal: executionSignal,
          },
          (target, execution, adapter, context) =>
            reviewWithEvidence(state, factoryId, roundNumber, verifyNode.verificationRef, adapter, {
              providerId: target.provider, execution, role: reviewerDef.roleContext,
              specView, plan: adapterPlan, changedFiles, runtime: { ...worktreeRuntime, ...context },
            }, gitCtx),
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
        await checkout?.assertClean();
        const proof = requireReviewProof(runDir, state, roundNumber, reviewed.result);
        state.lastReview = {
          ...reviewed.result,
          ...(reviewed.execution.model && !reviewed.result.model ? { model: reviewed.execution.model } : {}),
          ...(reviewed.execution.reasoningEffort && !reviewed.result.reasoningEffort
            ? { reasoningEffort: reviewed.execution.reasoningEffort }
            : {}),
        };
        state.providersUsed.push(reviewed.providerId);
        const reviewArtDir = writeRoleAttemptArtifacts(runDir, reviewerRole, reviewAttemptNum, {
          contextBundle: { proof },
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
        trace.finishStage(reviewed.result.approved ? "passed" : "rejected",
          reviewed.result.approved ? undefined : "review_rejected", ["result:" + digest(reviewed.result),
            "proof:" + proof.digest]);
        touchHeartbeat("verify", reviewNodeId);
        if (proof.status === "needs_verification") {
          throw new ReviewEvidenceError("review_rejected_" + proof.reason, proof.digest);
        }
        if (requireApprove && !reviewed.result.approved) {
          requireReviewProof(runDir, state, roundNumber, state.lastReview, verifyNode.verificationRef);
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
        trace.startStage("gate", "gate");
        touchHeartbeat("gate", "gate");
        trace.gateStatus("running", "requirements_met");
        upsertNodeState(state, { nodeId: "gate", stage: "gate", kind: "shell", status: "running" });
        saveRunState(runDir, state);
        emit("stage.changed", { stage: "gate", round: roundNumber });
        if (revision) {
          if (!checkout || !subject || !state.lastReview?.approved) throw new Error("Incomplete revision verification");
          await checkout.assertClean();
          if (await resolveBase(state.targetRepo, state.baseBranch, gitCtx) !== state.baseSha) throw new Error("Git base changed during verification");
        } else if (await resolveBase(state.worktreePath, "HEAD", gitCtx) !== state.baseSha) {
          throw new Error("Unexpected Git commit in worktree");
        }
        if (reviewEnabled && !revision) {
          const current = await getChangedFiles(state.worktreePath, gitCtx);
          if (digest(current) !== digest(changedFiles) ||
              reviewChange(state, current, specView, reviewerDef.roleContext) !== verification.changeDigest) {
            throw new ReviewEvidenceError("stale_snapshot");
          }
        }
        if (reviewEnabled) requireReviewProof(runDir, state, roundNumber, state.lastReview, verifyNode.verificationRef);
        assertFresh(state.inputDigest, versions);
        checkExecution();
        if (state.checkpoint) {
          state.checkpoint.candidateDigest = flowDigest(candidateFiles(state.worktreePath, changedFiles, state.baseSha!));
          if (state.checkpoint.candidateDigest !== verifiedCandidate) throw new Error("Candidate changed after verification began.");
        }
        if (!revision && config.runtime.commitMode === "commit") {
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

        if (!revision) {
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
        }

        trace.finishStage("passed");
        touchHeartbeat("gate", "gate");
        trace.gateStatus("passed", "local_verified", ["checks:" + digest(state.lastChecks),
          ...(state.lastReview ? ["review:" + digest(state.lastReview)] : [])]);
        const receipt = finish(writeRunReceipt(runDir, state, spec, changedFiles, [], ledgerPath));
        emit("session.completed", {
          status: "passed",
          ...(receipt.visualAcceptance?.required ? { visualAcceptance: receipt.visualAcceptance.status } : {}),
          commitSha: state.commitSha,
          changedFilesCount: changedFiles.length,
        });
        return receipt;
      }

      const rejection = verification.allPassed ? "review_rejected" : "checks_failed";
      trace.gateStatus("failed", rejection);
      if (revision || (native && !continuation) || state.repairRound >= maxRepairRounds) {
        if (native && !continuation) state.warnings.push("Native execution cannot accept repair feedback. Inspect the worktree before retrying.");
        state.status = revision ? "failed_error" : "failed_exhausted";
        state.currentStage = "gate";
        if (revision) state.error = "Read-only verification stopped: " + rejection + ". No repair dispatched.";
        saveRunState(runDir, state);
        const receipt = finish(writeRunReceipt(runDir, state, spec, changedFiles, scopeViolations, ledgerPath));
        emit("session.failed", { status: state.status, reason: rejection, repairRound: state.repairRound });
        return receipt;
      }
      if (native && continuation) {
        // Keep the original provider and session. Never fail over a repair to a new goal.
        if (await resolveBase(state.worktreePath, "HEAD", gitCtx) !== state.baseSha ||
            await resolveBase(state.targetRepo, state.baseBranch, gitCtx) !== state.baseSha) {
          throw new Error("Git base changed before native feedback");
        }
        activeBuilderTargets = [continuation.target];
        repairFeedback = nativeFeedback(verification.checks, !reviewApproved);
        repairRoute = trace.route(candidateSpan, rejection, true, ["gate:r" + roundNumber]);
        state.repairRound += 1;
        await checkpoint("repair", candidateSpan);
        saveRunState(runDir, state);
        continue;
      }
      const previousRoute = state.builderRouteIndex;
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
        state.builderRouteIndex + 1 < activeBuilderTargets.length
      ) {
        state.builderRouteIndex += 1;
        state.consecutiveSameCauseFailures = 0;
        const nextTarget = activeBuilderTargets[state.builderRouteIndex]!;
        const nextLabel = nextTarget.model
          ? `${nextTarget.provider} (${nextTarget.model})`
          : nextTarget.provider;
        state.warnings.push(
          `Escalated builder provider to '${nextLabel}' after ${escalateAfterSameCause} consecutive same-cause failures.`
        );
      }

      repairRoute = trace.route(candidateSpan, previousRoute !== state.builderRouteIndex
        ? "same_cause_escalation" : rejection, true, ["gate:r" + roundNumber]);
      state.repairRound += 1;
      repairFeedback = verification.allPassed
        ? reviewFeedback
        : verification.redactedFeedbackForBuilder;
      saveRunState(runDir, state);
    }
  } catch (err) {
    outputForwarder.flush();
    if (executionSignal.aborted) {
      try { checkExecution(); } catch (limit) { err = limit; }
    }
    const isCancelled = (err instanceof Error && err.name === "AbortError") || Boolean(signal?.aborted);
    const reason = isCancelled ? "operator_cancelled" : err instanceof Error && err.message.startsWith("Exceeded maxTotalMinutes budget (")
      ? "budget_exceeded" : err instanceof Error && err.message === "Work order deadline expired" ? "deadline_exceeded"
      : err instanceof Error && err.message === "Approval expired" ? "approval_expired"
      : adapterFailure(err)?.reason ?? "execution_error";
    if (err instanceof ReviewEvidenceError && state.reviewProof?.round === state.repairRound + 1 &&
        ["approved", "code_defect"].includes(state.reviewProof.status)) {
      state.reviewProof.invalidatedBy = err.reason;
      if (state.lastReview?.approved) state.lastReview = null;
    }
    trace.abort(isCancelled, reason);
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
    const receipt = finish(writeRunReceipt(runDir, state, spec, changedFiles, scopeViolations, ledgerPath));
    emit(isCancelled ? "session.cancelled" : "session.failed", {
      status: state.status,
      error: state.error,
    });
    return receipt;
  } finally {
    try { checkout?.cleanup(); } finally {
      lease?.release();
      pool.releaseRunLeases(state.runId, Date.now(), factoryId);
    }
  }
}

export async function runWorkOrder(opts: RunWorkOrderOptions): Promise<RunReceipt> {
  if ("revision" in opts || "headSha" in opts || "baseSha" in opts || "mode" in opts) {
    throw new Error("Use the dedicated verifyRevision operation for pinned commits.");
  }
  return executeOrder(opts);
}

export type VerifyRevisionOptions = Omit<RunWorkOrderOptions, "approve" | "dryRunPlanOnly"> & RevisionRequest;

export async function verifyRevision(opts: VerifyRevisionOptions): Promise<RunReceipt> {
  if (("approve" in opts && opts.approve) || ("dryRunPlanOnly" in opts && opts.dryRunPlanOnly)) {
    throw new Error("Revision verification requires separate admission");
  }
  return executeOrder({ ...opts, approve: false, dryRunPlanOnly: false }, revisionRequest(opts));
}

async function executeOrder(opts: RunWorkOrderOptions, revision?: RevisionRequest): Promise<RunReceipt> {
  const absConfigPath = path.resolve(opts.configPath);
  const configDir = path.dirname(absConfigPath);
  const config = loadFactoryConfig(absConfigPath, { homeDir: opts.homeDir });

  if (!opts.factoryId && config.runtime.approvalProvenance === "strict") {
    opts = { ...opts, factoryId: slugifyFactoryId(config.metadata.name) };
  }
  const absSpecPath = path.resolve(opts.specPath);
  const specDir = path.dirname(absSpecPath);
  const projectsDir = opts.projectsDir ?? path.join(configDir, "projects");
  const pipelinesDir = opts.pipelinesDir ?? path.join(configDir, "pipelines");
  const resolved = resolveEffectiveWorkOrder(absSpecPath, config, { projectsDir, pipelinesDir });
  const spec = resolved.spec;
  if (revision) {
    if (revision.projectId && revision.projectId !== resolved.projectId) throw new Error("Wrong revision project");
    if (resolved.project && fs.realpathSync(path.resolve(configDir, resolved.project.target.repo)) !==
        fs.realpathSync(resolveTargetRepo(spec, specDir))) throw new Error("Invalid revision repository for project");
    if (spec.gates.review?.enabled === false || spec.gates.review?.requireApprove === false) {
      throw new Error("Revision verification requires independent review");
    }
    if (spec.executionNodes?.some(n => n.kind === "pipeline" && n.version !== revision.headSha)) {
      throw new Error("Pipeline version does not match the verification target");
    }
  }

  const runId = opts.runId ?? generateRunId(spec.metadata.id);
  const runsDir = opts.runsDir ? path.resolve(opts.runsDir) : resolveRunsDir(config, configDir);
  checkRunId(runId);
  if (opts.previousRunId !== undefined) {
    checkRunId(opts.previousRunId);
    const priorDir = path.join(runsDir, opts.previousRunId);
    const priorFile = path.join(priorDir, "state.json");
    if (!fs.existsSync(priorFile) || !fs.lstatSync(priorDir).isDirectory() || !fs.lstatSync(priorFile).isFile()) {
      throw new Error("Unknown previous run in this scope");
    }
    const prior = loadRunState(priorDir);
    if (prior.revision && !revision) throw new Error("A revision rerun requires verifyRevision and pinned commits");
    if (prior.runId !== opts.previousRunId || prior.configPath !== absConfigPath ||
        prior.factoryId !== opts.factoryId || prior.projectId !== resolved.projectId ||
        prior.specId !== spec.metadata.id || prior.requirementId !== (spec.metadata.requirementId ?? spec.metadata.id)) {
      throw new Error("Unknown previous run in this scope");
    }
    if (prior.status === "running" && (prior.execution?.effective === "native" || prior.nativeAttempt)) {
      throw new Error("The original native run is still running. Wait for verification and any repairs.");
    }
    if (prior.nativeCheckpoint || needsNativeReconciliation(prior)) {
      throw new Error("Reconcile the original native task before retrying. Its outcome is unconfirmed.");
    }
  }
  const targetRepo = resolveTargetRepo(spec, specDir);
  const workflowVersion = resolved.projectId
    ? pinWorkflow(configDir, opts.factoryId ?? path.basename(configDir), resolved.projectId, resolved.pipeline, {
      spec, targetRepo, registeredRepo: resolved.project?.target.repo,
    })
    : undefined;
  const runDir = path.join(runsDir, runId);

  const branchPrefix = spec.target.branchPrefix ?? "factory/";
  const worktreeBranch = revision ? "HEAD" : `${branchPrefix}${runId}`;
  const worktreePath = revision ? path.join(runDir, "verification", "source") : config.runtime.worktreesDir
    ? path.resolve(configDir, config.runtime.worktreesDir, runId)
    : path.join(runDir, "worktree");

  const now = new Date().toISOString();
  const execution = selectExecution(spec, !!revision);
  const state: RunState = {
    execution,
    ...(opts.dryRunPlanOnly ? { previewPending: true } : {}),
    apiVersion: "software-factory/v1",
    kind: "RunState",
    revision,
    runId,
    ...(opts.previousRunId ? { previousRunId: opts.previousRunId } : {}),
    ...(resolved.pipelineId === "feature-dev" || spec.visualAcceptance ? {
      visualPolicy: { required: !!spec.visualAcceptance, states: spec.visualAcceptance?.states ?? ["default"] },
    } : {}),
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
    approvalProvenance: config.runtime.approvalProvenance ?? "audit",
    approved: !config.runtime.approvalMode && opts.approve === true && config.runtime.approvalProvenance !== "strict",
    startedAt: now,
    updatedAt: now,
    targetRepo,
    baseBranch: spec.target.baseBranch ?? revision?.baseSha ?? "",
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

  if (!opts.dryRunPlanOnly && spec.metadata.riskLevel !== "red") verifyDevelopment(state, config, opts[checkpointGuard]);
  const releaseOwner = withSpecAdmission(runsDir, spec.metadata.id, () => {
    const owner = activeOwner(runsDir, opts.factoryId, spec.metadata.id);
    if (owner?.rootRunId !== opts[sessionOwner]) throw new Error("Work order belongs to a different composition.");
    fs.mkdirSync(runDir);
    const release = claimTraceOwner(runDir);
    try {
      saveRunState(runDir, state);
      return release;
    } catch (error) {
      release();
      throw error;
    }
  });
  try {
    emitEngine(runDir, { kind: "run", type: "run.created", spanId: "run", status: "running",
      occurredAt: now, relatedRunId: state.previousRunId, local: "pending" });
    if (spec.execution) {
      emitEngine(runDir, { kind: "decision", type: "execution.selected", spanId: "decision:execution",
        parentSpanId: "run", status: "confirmed", reason: execution.reason });
    }
    try {
      opts.onEvent?.("session.created", {
        runId,
        execution: { ...execution },
        specId: spec.metadata.id,
        ...(resolved.projectId ? { projectId: resolved.projectId } : {}),
        ...(resolved.pipelineId ? { pipelineId: resolved.pipelineId } : {}),
        riskLevel: spec.metadata.riskLevel,
        dryRunPlanOnly: Boolean(opts.dryRunPlanOnly),
      });
    } catch {
      // Observers cannot interrupt a newly claimed run.
    }
    return await executePipeline(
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
        guard: opts[checkpointGuard],
        projectsDir, pipelinesDir,
        project: resolved.project,
        pipeline: resolved.pipeline,
      }
    );
  } finally {
    releaseOwner();
  }
}

export class StillWaiting extends Error {}

export async function checkApprovalSnapshot(dir: string, state: RunState, config: FactoryConfig,
  { spec, project, pipeline }: { spec: WorkOrder; project?: ProjectConfig; pipeline?: PipelineConfig }) {
  const base = await resolveBase(state.targetRepo, state.baseBranch, config.runtime);
  if (base !== state.baseSha || spec.metadata.riskLevel === "red" ||
      resolveTargetRepo(spec, path.dirname(state.specPath)) !== state.targetRepo ||
      runSnapshot(state, spec, config, pipeline) !== state.inputDigest) {
    throw new Error("Run inputs, permissions or Git base changed. Replan as a new run.");
  }
  const { versions, gaps } = resolveInputs(spec, project);
  if (Object.entries(state.inputVersions ?? {}).some(([id, version]) => versions[id] !== version)) {
    throw new Error("External input version changed. Replan as a new run.");
  }
  if (state.plan && digest(JSON.parse(fs.readFileSync(path.join(dir, "plan.json"), "utf8"))) !== digest(state.plan)) {
    throw new Error("Plan changed. Replan as a new run.");
  }
  return { gaps };
}

export async function prepareResume(opts: ResumeRunOptions): Promise<() => Promise<RunReceipt>> {
  checkRunId(opts.runId);
  const absConfigPath = path.resolve(opts.configPath);
  const configDir = path.dirname(absConfigPath);
  const config = loadFactoryConfig(absConfigPath, { homeDir: opts.homeDir });
  const runsDir = opts.runsDir ? path.resolve(opts.runsDir) : resolveRunsDir(config, configDir);
  const runDir = path.join(runsDir, opts.runId);
  if (!fs.existsSync(runDir)) throw new Error("Unknown run");
  const release = claimApproval(runDir);
  try {
    const state = loadRunState(runDir);
    if (hasReconciliationMarker(runDir, state)) throw new Error("Recovery is incomplete or requires manual reconciliation");
    const savedVersion = digest(state);
    if (state.runId !== opts.runId || state.configPath !== absConfigPath ||
        (opts.factoryId && state.factoryId !== opts.factoryId)) throw new Error("Run identity changed");
    if (strictApproval(state, config)) state.approvalProvenance = "strict";
    if (opts.grantRef !== undefined) {
      if (opts.approve !== true || opts.continuePlan) throw new Error("Authorization requires an explicit approval");
      if (isApprovalReplay(state, "approve", opts)) {
        const receipt = currentReceipt(runDir, state);
        return async () => receipt;
      }
      if (state.status !== "paused_for_approval" || state.wait?.reason === "dry_run_plan_only") throw new Error("Invalid authorization target");
    }
    if (opts.expectedReceiptDigest !== undefined &&
        digest(JSON.parse(fs.readFileSync(path.join(runDir, "receipt.json"), "utf8"))) !== opts.expectedReceiptDigest) {
      throw new Error("Stale waiting receipt");
    }
    if (state.status !== "paused_for_approval" && state.status !== "waiting_inputs") {
      throw new Error(`Run is not waiting (${state.status}). Inspect any side effects before starting a new run.`);
    }
    if (state.wait?.reason === "builder_input") {
      throw new StillWaiting("Resolve the builder request and replan as a new run. The existing workspace cannot be replayed.");
    }
    const recovering = !!state.nativeCheckpoint;
    if (recovering && (state.wait?.reason !== "recovery" || state.status !== "waiting_inputs" ||
        !opts.homeDir || opts.reasoningEffort || opts.approve || opts.continuePlan || !state.worktreeCreated)) {
      throw new Error("Invalid native checkpoint resume");
    }
    if (state.worktreeCreated && !recovering) throw new Error("The existing workspace requires reconciliation");
    if (!state.wait || !state.inputDigest || !state.inputVersions || !state.baseSha ||
        !Number.isFinite(Date.parse(state.wait.since)) || (!recovering && !(state.revision ? ["plan", "verify"] : ["plan", "build"]).includes(state.currentStage))) {
      throw new Error("Missing resume snapshot. Replan as a new run.");
    }
    if (state.wait.approvalId !== opts.approvalId) throw new Error("Missing or stale approval id");
    if (state.revision && (state.worktreeCreated || state.worktreePath !== path.join(runDir, "verification", "source") ||
        state.wait.reason === "dry_run_plan_only" || state.repairRound !== 0)) {
      throw new Error("Invalid verification workspace snapshot");
    }
    const preview = state.status === "paused_for_approval" && state.wait.reason === "dry_run_plan_only";
    if (opts.continuePlan && (!preview || opts.approve)) throw new Error("Expected an unapproved plan preview");
    if (state.status === "paused_for_approval" && !preview && opts.approve !== true) throw new Error("Explicit approval required");
    if (state.approvalProvenance === "strict" && opts.reasoningEffort && opts.reasoningEffort !== state.reasoningEffortOverride) {
      throw new Error("Run permissions changed. Replan as a new run.");
    }
    const projectsDir = opts.projectsDir ?? path.join(configDir, "projects");
    const pipelinesDir = opts.pipelinesDir ?? path.join(configDir, "pipelines");
    const { spec, project, pipeline } = resolveEffectiveWorkOrder(state.specPath, config, { projectsDir, pipelinesDir });
    if (!matchesExecution(state, spec)) {
      throw new Error("Run execution mode changed. Replan as a new run.");
    }
    if (state.revision && project && fs.realpathSync(path.resolve(configDir, project.target.repo)) !== fs.realpathSync(state.targetRepo)) {
      throw new Error("Revision repository changed. Replan as a new run.");
    }
    // Legacy low-level yellow previews may advance to a separate yellow wait, never to execution.
    if (preview && !opts.continuePlan && !(state.approvalProvenance !== "strict" && opts.approve && spec.metadata.riskLevel === "yellow")) {
      throw new Error("Plan preview requires explicit --continue-plan");
    }
    verifyDevelopment(state, config, opts[checkpointGuard]);
    const { gaps } = await checkApprovalSnapshot(runDir, state, config, { spec, project, pipeline });
    const deps = checkDependencies(runDir, state, config, projectsDir, pipelinesDir);
    if (deps.missing.length) throw new StillWaiting("Upstream work orders are not ready");
    const resource = spec.executionNodes?.find(n => n.kind === "resource");
    if (resource && state.wait.reason === "resources" && !matchingResources(config, resource.capabilities).length) {
      throw new StillWaiting("No matching resource");
    }
    if (state.wait.reason === "external_inputs" && gaps.length) throw new StillWaiting("External inputs still missing");
    const verifierReady = state.wait.reason === "verifier_environment";
    if (verifierReady &&
        !await hasVerifierCapabilities(spec, path.join(configDir, "holdout"), config.runtime,
          // A probe can still reject resume. Do not create the first journal
          // entry of a legacy run before its waiting snapshot can be frozen.
          fs.existsSync(path.join(runDir, "trace", "events.jsonl"))
            ? { runDir, parentSpanId: waitSpanId(state.wait), nodeId: "verifier" } : undefined)) {
      throw new StillWaiting("Verifier environment still unavailable");
    }
    const wait = state.wait;
    const priorWaitingMs = state.waitingMs ?? 0;
    const { approvalId, nodeId } = wait;
    const approved = !preview && opts.approve === true && state.status === "paused_for_approval";
    if (approved) (state.operatorActions ??= []).push("approve");
    if (approved && state.wait.reason === "node_review") {
      const id = state.wait.nodeId!;
      const prior = state.confirmations?.[id];
      if (prior?.status !== "review") throw new Error("Missing node review");
      state.confirmations![id] = { ...prior, status: "confirmed", source: "human" };
    }
    // Only a yellow-gate approval authorizes that transition. Intake review and previews have narrower scope.
    if (!recovering) state.approved = approved && state.wait.reason === "yellow_gate_approval";
    if (recovering && (expiredBuildGrant(state, runDir) || gaps.length ||
        (spec.metadata.riskLevel === "yellow" && !state.approved && !state.checkpoint))) {
      throw new Error("Native checkpoint approval or inputs expired");
    }
    if (state.wait.reason === "resources" && !state.worktreeCreated) {
      const prior = state.approvalHistory?.findLast(row => row.reason === "yellow_gate_approval");
      if (prior?.authorization && validBuildGrant(state, runDir, prior)) state.approved = true;
    }
    if (approved && state.wait.reason === "decision_gate_escalation") {
      upsertNodeState(state, { nodeId: "decision:intake", stage: "intake", kind: "decision", status: "passed" });
    }
    assertTimeLimits(spec, approved);
    if (opts.approvalExpiresAt !== undefined && !(Date.parse(opts.approvalExpiresAt) > Date.now())) {
      throw new Error("Host approval expired");
    }
    if (opts.reasoningEffort) state.reasoningEffortOverride = opts.reasoningEffort;
    const latestState = loadRunState(runDir);
    if (digest(latestState) !== savedVersion) throw new Error("Run state changed");
    if (approved || preview) {
      const receipt: RunReceipt = JSON.parse(fs.readFileSync(path.join(runDir, "receipt.json"), "utf8"));
      const expectedReceiptDigest = digest(receipt);
      if (!matchesWaitingReceipt(state, receipt) ||
          (opts.expectedReceiptDigest !== undefined && opts.expectedReceiptDigest !== expectedReceiptDigest)) {
        throw new Error("Stale waiting receipt");
      }
      const actions = waitingActions(runDir, state);
      if (actions.kind === "superseded" || actions.kind === "unavailable") throw new Error("Missing, expired or superseded approval binding");
      if (actions.kind === "compare" && actions.relatedRunId !== opts.comparedRunId) {
        throw new Error("Compare newer run before approving. Use --compared-run " + actions.relatedRunId);
      }
      if (opts.comparedRunId !== undefined && actions.relatedRunId !== opts.comparedRunId) throw new Error("Stale comparison");
      if (approved) recordApprovalDecision(state, "approve", { ...opts, expectedReceiptDigest }, runDir);
    }
    const scope = { homeDir: opts.homeDir!, state, runDir, config };
    const restored = recovering ? await inspectTurn(scope) : undefined;
    if (restored && !await hasVerifierCapabilities(spec, path.join(configDir, "holdout"), config.runtime)) {
      throw new StillWaiting("Verifier environment still unavailable");
    }
    const releaseOwner = claimTraceOwner(runDir);
    let recoveredLease: ReturnType<typeof reserveResource>;
    try {
      if (restored && resource) {
        const eligible = matchingResources(config, resource.capabilities).filter(id => id === state.resourceId);
        recoveredLease = reserveResource(scope.homeDir, eligible);
        if (!recoveredLease) throw new StillWaiting("Original resource unavailable");
      }
      if (restored) consumeTurn(scope);
      // Freeze the old waiting snapshot while resume.lock still protects it.
      // An unauthorized, stale or read-only request never reaches this point.
      freezeLegacyBeforeMutation(runDir);
      state.status = "running";
      state.error = null;
      saveRunState(runDir, state);
      const resumedFrom = waitSpanId(wait);
      if (approved && wait.reason !== "dry_run_plan_only") traceApproval(runDir, state, "approved", resumedFrom);
      closeTraceWait(runDir, wait, "passed", (state.waitingMs ?? 0) - priorWaitingMs);
      emitEngine(runDir, { kind: "run", type: "run.resumed", spanId: "run", status: "running",
        sourceEventId: "resume:" + resumedFrom, reason: wait.reason, waitingMs: state.waitingMs, local: "pending" });
      if (approved) {
        try {
          opts.onEvent?.("session.approved", { stage: state.currentStage, approvalId, nodeId });
        } catch {
          // Observers cannot interrupt a claimed run.
        }
      }
      let started = false;
      return async () => {
        if (started) throw new Error("Resume already consumed");
        started = true;
        try {
          // Approval of intake does not authorize turning a preview into a real dispatch.
          return await executePipeline(state, spec, config, configDir, runDir, state.previewPending, opts.onEvent, opts.signal, {
            homeDir: opts.homeDir, projectsDir, pipelinesDir, project, pipeline, verifierReady: !!restored || verifierReady, resumedFrom, restored, recoveredLease, guard: opts[checkpointGuard],
          });
        } finally {
          releaseOwner();
        }
      };
    } catch (error) {
      recoveredLease?.release();
      releaseOwner();
      throw error;
    }
  } finally {
    release();
  }
}

export async function resumeRun(opts: ResumeRunOptions): Promise<RunReceipt> {
  const execute = await prepareResume(opts);
  return execute();
}
