import fs from "node:fs";
import path from "node:path";
import { loadContextSnippets } from "../adapters/prompts.js";
import {
  loadFactoryConfig,
  resolveEffectiveWorkOrder,
  resolveRoleDefinition,
} from "../config/loader.js";
import { isPidAlive } from "../daemon/lock.js";
import { loadRunState, saveRunState, writeJsonAtomic, writeRunReceipt } from "../engine/gate.js";
import { resolveInputs } from "../engine/inputs.js";
import type { SoftwareFactoryKernel } from "../kernel/kernel.js";
import { digest } from "../state/actions.js";
import { waitSpanId } from "../trace/runtime.js";
import { appendTrace, freezeLegacyBeforeMutation, readTrace } from "../trace/store.js";
import type {
  FactoryConfig,
  PipelineConfig,
  RunReceipt,
  RunState,
  RunStatus,
  SideEffectKind,
  SideEffectRecord,
  StageName,
  WorkOrder,
} from "../types.js";
import { getChangedFiles, inspectRepo, resolveBase, type GitExecContext } from "../workspace/git-worktree.js";

export const RECONCILIATION_FILENAME = "reconciliation.json";

const SAFE_PRE_BUILD_STAGES = new Set<StageName>(["intake", "plan", "verify"]);
const NON_MUTATING_SIDE_EFFECT_KINDS = new Set<SideEffectKind>([
  "decision_audit",
  "test_report",
  "compiled_config",
]);

export type SuggestedReconciliationAction = "replan" | "discard_and_retry" | "manual_takeover";

export interface ReconciliationReport {
  runId: string;
  factoryId: string;
  classification: "needs_reconciliation";
  reason: string;
  dirtyFiles: string[];
  sideEffectsCount: number;
  lastStage: StageName;
  suggestedActions: SuggestedReconciliationAction[];
  detectedAt: string;
}

export interface ReconcileRunOptions {
  runDir: string;
  factoryId?: string;
  config?: FactoryConfig;
  projectsDir?: string;
  pipelinesDir?: string;
  activeRunIds?: ReadonlySet<string>;
  now?: () => Date;
  dryRun?: boolean;
}

export interface ReconcileRunResult {
  runId: string;
  factoryId: string;
  runDir: string;
  previousStatus: RunStatus;
  newStatus: RunStatus;
  classification:
    | "safe_auto_resume"
    | "needs_reconciliation"
    | "skipped_live"
    | "skipped_non_running";
  reason: string;
  reconciliationPath?: string;
  report?: ReconciliationReport;
}

export interface ReconcileStartupOptions {
  factoryIds?: string[];
  activeRunIds?: ReadonlySet<string>;
  now?: () => Date;
  dryRun?: boolean;
}

export interface ReconcileStartupSummary {
  scannedFactories: string[];
  scannedRuns: number;
  safeAutoResume: ReconcileRunResult[];
  needsReconciliation: ReconcileRunResult[];
  skippedLive: ReconcileRunResult[];
  errors: Array<{ factoryId: string; runId?: string; error: string }>;
}

function readTraceOwnerPid(runDir: string): { pid: number | null; alive: boolean } {
  const ownerFile = path.join(runDir, "trace-owner.json");
  try {
    const stat = fs.lstatSync(ownerFile, { throwIfNoEntry: false });
    if (!stat || !stat.isFile()) return { pid: null, alive: false };
    const parsed = JSON.parse(fs.readFileSync(ownerFile, "utf8")) as { pid?: unknown };
    if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
      return { pid: parsed.pid, alive: isPidAlive(parsed.pid) };
    }
  } catch {
    // Malformed or unreadable owner marker counts as missing/dead.
  }
  return { pid: null, alive: false };
}

function cleanupDeadTraceOwner(runDir: string): void {
  const ownerFile = path.join(runDir, "trace-owner.json");
  const owner = readTraceOwnerPid(runDir);
  if (owner.alive) return;
  try {
    if (fs.existsSync(ownerFile)) {
      fs.unlinkSync(ownerFile);
    }
  } catch {
    // Best-effort cleanup after state has transitioned out of running.
  }
}

export function readReconciliationReport(runDir: string): ReconciliationReport | null {
  const filePath = path.join(runDir, RECONCILIATION_FILENAME);
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<ReconciliationReport>;
    if (
      parsed &&
      parsed.classification === "needs_reconciliation" &&
      typeof parsed.runId === "string" &&
      typeof parsed.reason === "string"
    ) {
      return parsed as ReconciliationReport;
    }
  } catch {
    // Fallback below if corrupt
  }
  return null;
}

export function hasReconciliationMarker(
  runDir: string,
  state?: { error?: string | null; wait?: RunState["wait"] }
): boolean {
  if (fs.existsSync(path.join(runDir, RECONCILIATION_FILENAME))) {
    const report = readReconciliationReport(runDir);
    if (!report || report.classification === "needs_reconciliation") return true;
  }
  if (typeof state?.error === "string" && state.error.startsWith("needs_reconciliation")) {
    return true;
  }
  if (state?.wait?.gaps?.some((g) => g.inputs.includes("needs_reconciliation"))) {
    return true;
  }
  return false;
}

function inspectRunSideEffects(
  runDir: string,
  runId: string
): { mutatingCount: number; corrupt: boolean } {
  const filePath = path.join(runDir, "side-effects.json");
  if (!fs.existsSync(filePath)) return { mutatingCount: 0, corrupt: false };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!Array.isArray(parsed)) return { mutatingCount: 1, corrupt: true };
    const entries = (parsed as SideEffectRecord[]).filter(
      (entry) => !entry.runId || entry.runId === runId
    );
    const mutating = entries.filter((entry) => !NON_MUTATING_SIDE_EFFECT_KINDS.has(entry.kind));
    return { mutatingCount: mutating.length, corrupt: false };
  } catch {
    return { mutatingCount: 1, corrupt: true };
  }
}

function hasInFlightRemoteA2aTask(
  runDir: string,
  state: RunState,
  config?: FactoryConfig
): boolean {
  const isA2aProvider = (providerId?: string): boolean => {
    if (!providerId || !config?.providers) return false;
    return config.providers[providerId]?.kind === "aether-a2a";
  };

  for (const node of state.nodes ?? []) {
    if (node.status === "running" && isA2aProvider(node.assignedProvider)) {
      return true;
    }
  }

  try {
    const journal = readTrace(runDir);
    const activeA2aSpans = new Set<string>();
    const activeDispatchSpans = new Set<string>();

    for (const ev of journal.events) {
      if (ev.kind === "dispatch" && ev.type === "dispatch.sent") {
        if (isA2aProvider(ev.providerId) || Boolean(ev.taskId)) {
          activeDispatchSpans.add(ev.spanId);
        }
      } else if (
        ev.kind === "dispatch" &&
        ["failed", "cancelled", "rejected", "unknown"].includes(ev.status)
      ) {
        activeDispatchSpans.delete(ev.spanId);
      } else if (ev.kind === "agent" && ev.type === "agent.started") {
        if (isA2aProvider(ev.providerId) || Boolean(ev.taskId)) {
          activeA2aSpans.add(ev.spanId);
          if (ev.parentSpanId) activeDispatchSpans.delete(ev.parentSpanId);
        }
      } else if (
        ev.kind === "agent" &&
        ["passed", "failed", "cancelled", "rejected", "unknown"].includes(ev.status)
      ) {
        activeA2aSpans.delete(ev.spanId);
      }
    }

    if (activeA2aSpans.size > 0 || activeDispatchSpans.size > 0) {
      return true;
    }
  } catch {
    // Ignore trace read errors
  }

  return false;
}

function computeRunSnapshot(
  state: RunState,
  spec: WorkOrder,
  config: FactoryConfig,
  pipeline?: PipelineConfig
): string {
  const resolveRole = (stage: "planner" | "builder" | "reviewer") => {
    const role = spec.pipeline?.roles?.[stage] ?? stage;
    return resolveRoleDefinition(
      config,
      role,
      spec.pipeline?.roleOverrides?.[role] ?? spec.pipeline?.roleOverrides?.[stage],
      path.dirname(state.configPath),
      {
        pipelineEffort: spec.pipeline?.reasoningEffort,
        runtimeEffortOverride: state.reasoningEffortOverride,
      }
    );
  };
  const roles = {
    plannerDef: resolveRole("planner"),
    builderDef: resolveRole("builder"),
    reviewerDef: resolveRole("reviewer"),
  };
  const { resources: _resources, ...runtime } = config.runtime;
  return digest({
    spec,
    config: { ...config, runtime },
    pipeline,
    workflowVersion: state.workflowVersion,
    runId: state.runId,
    factory: state.factoryId,
    specPath: state.specPath,
    repo: fs.realpathSync(state.targetRepo),
    baseBranch: state.baseBranch,
    baseSha: state.baseSha,
    branch: state.worktreeBranch,
    path: state.worktreePath,
    plan: state.plan,
    roles,
    context: loadContextSnippets(state.targetRepo, spec.intent.contextFiles),
  });
}

function writeMinimalReceipt(
  runDir: string,
  state: RunState,
  changedFiles: string[]
): RunReceipt {
  const finishedAt = new Date().toISOString();
  const durationMs = Math.max(0, Date.parse(finishedAt) - Date.parse(state.startedAt));
  const finalStatus: Exclude<RunStatus, "running"> =
    state.status === "running" ? "failed_error" : state.status;
  const receipt: RunReceipt = {
    apiVersion: "software-factory/v1",
    kind: "RunReceipt",
    requirementId: state.requirementId,
    workflowVersion: state.workflowVersion,
    dependencyRuns: state.dependencyRuns,
    resourceId: state.resourceId,
    executionNodes: state.executionNodes,
    confirmations: state.confirmations,
    operatorActions: state.operatorActions,
    waitingMs: state.waitingMs ?? 0,
    executionMs: Math.max(0, durationMs - (state.waitingMs ?? 0)),
    wait: state.wait,
    evidence: {
      local: state.wait ? "pending" : "failed",
      delivery: "unknown",
      live: "unknown",
    },
    runId: state.runId,
    ...(state.factoryId ? { factoryId: state.factoryId } : {}),
    ...(state.projectId ? { projectId: state.projectId } : {}),
    ...(state.pipelineId ? { pipelineId: state.pipelineId } : {}),
    specId: state.specId,
    status: finalStatus,
    riskLevel: "yellow",
    startedAt: state.startedAt,
    finishedAt,
    durationMs,
    workspace: {
      targetRepo: state.targetRepo,
      baseBranch: state.baseBranch,
      worktreeBranch: state.worktreeBranch,
      worktreePath: state.worktreePath,
      commitSha: state.commitSha,
      changedFiles,
      scopeViolations: [],
    },
    checks: state.lastChecks ?? [],
    review: state.lastReview ?? null,
    repairRounds: state.repairRound ?? 0,
    providersUsed: Array.from(new Set(state.providersUsed ?? [])),
    warnings: state.warnings ?? [],
    nextAction:
      state.status === "waiting_inputs"
        ? `Resolve ${state.wait?.reason ?? "startup_recovery"} and resume ${state.runId}`
        : `Reconcile ${state.runId}: ${state.error ?? "needs_reconciliation"}`,
  };
  writeJsonAtomic(path.join(runDir, "receipt.json"), receipt);
  return receipt;
}

export async function reconcileRun(opts: ReconcileRunOptions): Promise<ReconcileRunResult> {
  const now = opts.now ?? (() => new Date());
  const runDir = path.resolve(opts.runDir);
  const state = loadRunState(runDir);
  const factoryId =
    state.factoryId ??
    opts.factoryId ??
    path.basename(path.dirname(state.configPath || runDir));
  const previousStatus = state.status;

  if (state.status !== "running") {
    return {
      runId: state.runId,
      factoryId,
      runDir,
      previousStatus,
      newStatus: state.status,
      classification: "skipped_non_running",
      reason: `Run is in non-running status '${state.status}'`,
    };
  }

  const existingReport = readReconciliationReport(runDir);
  if (existingReport) {
    return {
      runId: state.runId,
      factoryId,
      runDir,
      previousStatus,
      newStatus: state.status,
      classification: "skipped_non_running",
      reason: "Reconciliation report already exists",
      reconciliationPath: path.join(runDir, RECONCILIATION_FILENAME),
      report: existingReport,
    };
  }

  const owner = readTraceOwnerPid(runDir);
  if (opts.activeRunIds?.has(state.runId) || owner.alive) {
    return {
      runId: state.runId,
      factoryId,
      runDir,
      previousStatus,
      newStatus: state.status,
      classification: "skipped_live",
      reason: owner.alive
        ? `Owner process ${owner.pid} is still alive`
        : "Run is active in current kernel",
    };
  }

  let config = opts.config;
  if (!config && state.configPath && fs.existsSync(state.configPath)) {
    try {
      config = loadFactoryConfig(state.configPath);
    } catch {
      // Proceed with fallback metadata if factory config cannot be loaded.
    }
  }

  const gitCtx: GitExecContext = {
    silentExecMode: config?.runtime.silentExecMode ?? "node-hidden",
    pythonwPath: config?.runtime.pythonwPath,
  };

  let resolvedWorkOrder: ReturnType<typeof resolveEffectiveWorkOrder> | undefined;
  if (config && state.specPath && fs.existsSync(state.specPath)) {
    try {
      const configDir = path.dirname(state.configPath);
      resolvedWorkOrder = resolveEffectiveWorkOrder(state.specPath, config, {
        projectsDir: opts.projectsDir ?? path.join(configDir, "projects"),
        pipelinesDir: opts.pipelinesDir ?? path.join(configDir, "pipelines"),
      });
    } catch {
      // Handle missing/broken spec safely below.
    }
  }

  const sideEffects = inspectRunSideEffects(runDir, state.runId);

  let dirtyFiles: string[] = [];
  let worktreeError: string | null = null;
  if (state.worktreePath && fs.existsSync(state.worktreePath)) {
    try {
      dirtyFiles = await getChangedFiles(state.worktreePath, gitCtx);
    } catch (err) {
      worktreeError = err instanceof Error ? err.message : String(err);
      dirtyFiles = ["<unreadable-worktree>"];
    }
  }

  const remoteA2aInFlight = hasInFlightRemoteA2aTask(runDir, state, config);

  let baseMismatchReason: string | null = null;
  let resolvedHeadSha: string | undefined;
  if (state.targetRepo && fs.existsSync(state.targetRepo)) {
    try {
      let branch = state.baseBranch;
      if (!branch) {
        const insp = await inspectRepo(state.targetRepo, gitCtx);
        if (!insp.isGitRepo) {
          baseMismatchReason = `Target repo is not a git repository: ${state.targetRepo}`;
        } else {
          branch = insp.currentBranch || "HEAD";
          if (!opts.dryRun) state.baseBranch = branch;
        }
      }
      if (!baseMismatchReason) {
        resolvedHeadSha = await resolveBase(state.targetRepo, branch || "HEAD", gitCtx);
        if (state.baseSha && resolvedHeadSha !== state.baseSha) {
          baseMismatchReason = `Base branch HEAD changed since run started (expected ${state.baseSha}, got ${resolvedHeadSha})`;
        }
      }
    } catch (err) {
      baseMismatchReason = `Unable to verify base branch HEAD: ${err instanceof Error ? err.message : String(err)}`;
    }
  } else if (state.baseSha) {
    baseMismatchReason = `Target repository does not exist to verify baseSha (${state.targetRepo})`;
  }

  const reconciliationReasons: string[] = [];
  if (!SAFE_PRE_BUILD_STAGES.has(state.currentStage)) {
    reconciliationReasons.push(`crashed during mutating stage '${state.currentStage}'`);
  }
  if (sideEffects.corrupt) {
    reconciliationReasons.push("corrupt side-effects.json cannot establish clean state");
  } else if (sideEffects.mutatingCount > 0) {
    reconciliationReasons.push(
      `recorded ${sideEffects.mutatingCount} mutating side-effect(s) in side-effects.json`
    );
  }
  if (worktreeError) {
    reconciliationReasons.push(`worktree inspection failed: ${worktreeError}`);
  } else if (dirtyFiles.length > 0) {
    reconciliationReasons.push(`worktree has ${dirtyFiles.length} uncommitted file(s)`);
  }
  if (remoteA2aInFlight) {
    reconciliationReasons.push("in-flight remote A2A task detected");
  }
  if (baseMismatchReason) {
    reconciliationReasons.push(baseMismatchReason);
  }
  if (resolvedWorkOrder?.spec.metadata.riskLevel === "red") {
    reconciliationReasons.push("red-gate work order requires manual handling");
  }
  if (state.currentStage === "intake" && config) {
    const intakeGate =
      resolvedWorkOrder?.pipeline?.decisionGates?.intake ?? config.decisionGates?.intake;
    if (
      intakeGate &&
      config.decisionUnits &&
      Object.keys(config.decisionUnits).length > 0 &&
      !state.nodes?.some((n) => n.nodeId === "decision:intake" && n.status === "passed")
    ) {
      reconciliationReasons.push("crashed before completing intake decision gate");
    }
  }

  if (reconciliationReasons.length > 0) {
    const reason = reconciliationReasons.join("; ");
    const detectedAt = now().toISOString();
    const report: ReconciliationReport = {
      runId: state.runId,
      factoryId,
      classification: "needs_reconciliation",
      reason,
      dirtyFiles,
      sideEffectsCount: sideEffects.mutatingCount,
      lastStage: state.currentStage,
      suggestedActions: ["replan", "discard_and_retry", "manual_takeover"],
      detectedAt,
    };
    const reconciliationPath = path.join(runDir, RECONCILIATION_FILENAME);

    if (!opts.dryRun) {
      writeJsonAtomic(reconciliationPath, report);
      for (const node of state.nodes ?? []) {
        if (node.status === "running") {
          node.status = "failed";
          node.finishedAt = detectedAt;
          node.error = `needs_reconciliation: ${reason}`;
        }
      }
      state.status = "failed_error";
      state.error = `needs_reconciliation: ${reason}`;
      saveRunState(runDir, state);

      if (resolvedWorkOrder) {
        writeRunReceipt(runDir, state, resolvedWorkOrder.spec, dirtyFiles, []);
      } else {
        writeMinimalReceipt(runDir, state, dirtyFiles);
      }

      freezeLegacyBeforeMutation(runDir);
      appendTrace(runDir, {
        kind: "run",
        type: "run.failed",
        status: "failed",
        spanId: "run",
        source: "recovery",
        sourceEventId: `recovery:reconcile:${state.runId}:${detectedAt}`,
        reason: "needs_reconciliation",
        stage: state.currentStage,
        occurredAt: detectedAt,
      });
      cleanupDeadTraceOwner(runDir);
    }

    return {
      runId: state.runId,
      factoryId,
      runDir,
      previousStatus,
      newStatus: opts.dryRun ? previousStatus : "failed_error",
      classification: "needs_reconciliation",
      reason,
      reconciliationPath,
      report,
    };
  }

  // Safe auto-resume classification: pre-build / non-mutated / clean worktree / baseSha matched
  const since = now().toISOString();
  const reason = `Crashed cleanly in stage '${state.currentStage}' with no mutating side effects`;

  if (!opts.dryRun) {
    if (!state.baseSha && resolvedHeadSha) {
      state.baseSha = resolvedHeadSha;
    }
    if (state.currentStage === "intake") {
      state.currentStage = "plan";
    }
    for (const node of state.nodes ?? []) {
      if (node.status === "running") {
        node.status = "pending";
      }
    }
    state.status = "waiting_inputs";
    state.approved = false;
    state.error = null;
    state.wait = {
      reason: "resources",
      since,
      gaps: [{ owner: "host", inputs: ["startup_recovery"] }],
    };

    if (resolvedWorkOrder && config) {
      if (!state.inputVersions) {
        state.inputVersions = resolveInputs(resolvedWorkOrder.spec, resolvedWorkOrder.project).versions;
      }
      if (!state.inputDigest) {
        state.inputDigest = computeRunSnapshot(
          state,
          resolvedWorkOrder.spec,
          config,
          resolvedWorkOrder.pipeline
        );
      }
      saveRunState(runDir, state);
      writeRunReceipt(runDir, state, resolvedWorkOrder.spec, [], []);
    } else {
      saveRunState(runDir, state);
      writeMinimalReceipt(runDir, state, []);
    }

    freezeLegacyBeforeMutation(runDir);
    const spanId = waitSpanId(state.wait);
    appendTrace(runDir, {
      kind: "wait",
      type: "wait.started",
      status: "waiting",
      spanId,
      parentSpanId: "run",
      source: "recovery",
      sourceEventId: `${spanId}:started`,
      reason: state.wait.reason,
      stage: state.currentStage,
      occurredAt: since,
    });
    cleanupDeadTraceOwner(runDir);
  }

  return {
    runId: state.runId,
    factoryId,
    runDir,
    previousStatus,
    newStatus: opts.dryRun ? previousStatus : "waiting_inputs",
    classification: "safe_auto_resume",
    reason,
  };
}

export async function reconcileOnStartup(
  kernel: SoftwareFactoryKernel,
  opts?: ReconcileStartupOptions
): Promise<ReconcileStartupSummary> {
  const factories = kernel.factories
    .list()
    .filter((f) => f.enabled && f.valid && (!opts?.factoryIds || opts.factoryIds.includes(f.id)));

  const summary: ReconcileStartupSummary = {
    scannedFactories: factories.map((f) => f.id),
    scannedRuns: 0,
    safeAutoResume: [],
    needsReconciliation: [],
    skippedLive: [],
    errors: [],
  };

  for (const factory of factories) {
    let config: FactoryConfig | undefined;
    try {
      config = loadFactoryConfig(factory.configPath, { homeDir: kernel.homeDir });
    } catch (err) {
      summary.errors.push({
        factoryId: factory.id,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    if (!fs.existsSync(factory.runsDir)) continue;
    const liveIds = new Set<string>(opts?.activeRunIds ?? []);
    for (const s of kernel.sessions.list({ factoryId: factory.id })) {
      if (s.live) liveIds.add(s.sessionId);
    }

    const entries = fs.readdirSync(factory.runsDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const runDir = path.join(factory.runsDir, ent.name);
      if (!fs.existsSync(path.join(runDir, "state.json"))) continue;

      try {
        const state = loadRunState(runDir);
        if (state.status !== "running") continue;
        summary.scannedRuns += 1;

        const res = await reconcileRun({
          runDir,
          factoryId: factory.id,
          config,
          projectsDir: factory.projectsDir,
          pipelinesDir: factory.pipelinesDir,
          activeRunIds: liveIds,
          now: opts?.now,
          dryRun: opts?.dryRun,
        });

        if (res.classification === "safe_auto_resume") {
          summary.safeAutoResume.push(res);
        } else if (res.classification === "needs_reconciliation") {
          summary.needsReconciliation.push(res);
        } else if (res.classification === "skipped_live") {
          summary.skippedLive.push(res);
        }
      } catch (err) {
        summary.errors.push({
          factoryId: factory.id,
          runId: ent.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return summary;
}
