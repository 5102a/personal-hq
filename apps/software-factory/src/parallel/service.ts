import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { findStructuredFileById, loadFactoryConfig, parseStructuredFile, resolveEffectiveWorkOrder } from "../config/loader.js";
import { resolveInputs } from "../engine/inputs.js";
import { runSnapshot } from "../engine/snapshot.js";
import { claim, digest } from "../state/actions.js";
import { writeJsonAtomic } from "../engine/gate.js";
import { execSilent } from "../exec/silent-exec.js";
import type { SoftwareFactoryKernel } from "../kernel/kernel.js";
import type {
  DeterministicCheck,
  HoldoutCheck,
  ProjectConfig,
  RiskLevel,
  RunWait,
  SilentExecMode,
} from "../types.js";
import {
  commitWorktree,
  createWorktree,
  inspectRepo,
  resolveBase,
  type GitExecContext,
} from "../workspace/git-worktree.js";
import {
  annotateDagCriticalPath,
  getReadyTasks,
  getTransitiveDependents,
  validateDag,
  type CriticalPathAnalysis,
  type DagTaskNode,
  type DagTaskStatus,
  type DagValidationResult,
  type ParallelFailurePolicy,
  type ParallelPlan,
} from "./dag.js";
import {
  IntegrationCoordinator,
  type ConflictRecord,
  type IntegrationBranchTask,
  type IntegrationReceipt,
  type IntegrationTaskStatus,
  type PostIntegrationQaRunner,
  type PostIntegrationReviewHook,
  type RollbackBranchResult,
} from "./integrator.js";
import {
  detectScopeOverlaps,
  resolveScopeOverlaps,
  ScopeLockManager,
  type ScopeOverlap,
  type ScopeOverlapPolicy,
} from "./scope-locks.js";

const PLAN_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,95}$/;

export interface ParallelTaskInput extends DagTaskNode {
  specPath?: string;
  branch?: string;
  worktreePath?: string;
  commitSha?: string;
  riskLevel?: RiskLevel;
}

export interface CreateParallelPlanInput {
  planId?: string;
  factoryId?: string;
  projectId: string;
  requirementId: string;
  repoPath?: string;
  baseSha?: string;
  integrationBranch?: string;
  failurePolicy?: ParallelFailurePolicy;
  overlapPolicy?: ScopeOverlapPolicy;
  nodes: ParallelTaskInput[];
}

export interface ParallelTaskRuntime {
  taskId: string;
  specId?: string;
  title?: string;
  role?: string;
  dependsOn: string[];
  allowedPaths?: string[];
  forbiddenPaths?: string[];
  joinGate?: boolean;
  failurePolicy?: ParallelFailurePolicy;
  estimatedDurationMs?: number;
  lockKeys?: string[];
  status: DagTaskStatus;
  specPath?: string;
  sessionId?: string;
  wait?: RunWait;
  branch?: string;
  worktreePath?: string;
  commitSha?: string;
  riskLevel?: RiskLevel;
  error?: string;
  startedAt?: string;
  finishedAt?: string;
}

export type ParallelPlanStatus =
  | "planned"
  | "running"
  | "ready_to_integrate"
  | "integrated"
  | "conflict_escalated"
  | "conflict"
  | "qa_failed"
  | "failed"
  | "rolled_back";

export interface ParallelRollbackEntry {
  failedTaskId: string;
  rolledBackTaskIds: string[];
  preservedTaskIds: string[];
  newIntegrationHeadSha: string;
  at: string;
}

export interface ParallelPlanRecord {
  apiVersion: "software-factory/v1";
  kind: "ParallelPlanState";
  plan: ParallelPlan;
  status: ParallelPlanStatus;
  overlapPolicy: ScopeOverlapPolicy;
  overlaps: ScopeOverlap[];
  addedEdges: Array<{ from: string; to: string }>;
  lockKeysByTask: Record<string, string[]>;
  validation: DagValidationResult;
  criticalPath: CriticalPathAnalysis;
  repoPath: string;
  standaloneRepo?: boolean;
  baseSha: string;
  tasks: Record<string, ParallelTaskRuntime>;
  integration?: IntegrationReceipt;
  rollbackHistory?: ParallelRollbackEntry[];
  conflict?: ConflictRecord;
  createdAt: string;
  updatedAt: string;
}

export interface CreateParallelPlanResult {
  plan: ParallelPlan;
  overlaps: ScopeOverlap[];
  validation: DagValidationResult;
  addedEdges: Array<{ from: string; to: string }>;
  lockKeysByTask: Record<string, string[]>;
  criticalPath: CriticalPathAnalysis;
  record: ParallelPlanRecord;
}

export interface ParallelTaskExecutionContext {
  plan: ParallelPlan;
  node: DagTaskNode;
  task: ParallelTaskRuntime;
  repoPath: string;
  baseSha: string;
  branch: string;
  worktreePath: string;
}

export interface ParallelTaskExecutionOutcome {
  ok?: boolean;
  status?: DagTaskStatus;
  branch?: string;
  worktreePath?: string;
  commitSha?: string;
  sessionId?: string;
  error?: string;
}

export type ParallelTaskExecutor = (
  ctx: ParallelTaskExecutionContext
) => Promise<ParallelTaskExecutionOutcome> | ParallelTaskExecutionOutcome;

export interface RunParallelPlanOptions {
  maxConcurrency?: number;
  approve?: boolean;
  prepareWorktrees?: boolean;
  retryFailedOrRolledBack?: boolean;
  taskExecutor?: ParallelTaskExecutor;
  autoIntegrate?: boolean;
  integrateOptions?: IntegrateParallelPlanOptions;
  lockTtlMs?: number;
}

export interface StepParallelPlanResult {
  record: ParallelPlanRecord;
  dispatchedTaskIds: string[];
  completedTaskIds: string[];
  failedTaskIds: string[];
  blockedTaskIds: string[];
  deferredTaskIds: string[];
  done: boolean;
}

export interface RunParallelPlanResult {
  record: ParallelPlanRecord;
  waves: number;
  completedTaskIds: string[];
  failedTaskIds: string[];
  blockedTaskIds: string[];
  integration?: IntegrationReceipt;
}

export interface IntegrateParallelPlanOptions {
  integrationRootDir?: string;
  branchPrefix?: string;
  prepareFresh?: boolean;
  forbiddenPaths?: string[];
  highRiskPaths?: string[];
  mechanicalFileThreshold?: number;
  qaRunner?: PostIntegrationQaRunner;
  deterministicChecks?: DeterministicCheck[];
  holdoutChecks?: Array<Pick<HoldoutCheck, "name" | "type" | "command" | "timeoutSec">>;
  holdoutDir?: string;
  reviewHook?: PostIntegrationReviewHook;
  defaultTimeoutSec?: number;
  silentExecMode?: SilentExecMode;
  pythonwPath?: string;
}

export interface RollbackParallelPlanOptions {
  preserveWorktrees?: boolean;
  forbiddenPaths?: string[];
  highRiskPaths?: string[];
  mechanicalFileThreshold?: number;
  silentExecMode?: SilentExecMode;
  pythonwPath?: string;
}

export interface RollbackParallelPlanResult extends RollbackBranchResult {
  planId: string;
  failedTaskId: string;
  record: ParallelPlanRecord;
}

function assertValidPlanId(planId: string): string {
  const trimmed = typeof planId === "string" ? planId.trim() : "";
  if (!trimmed || !PLAN_ID_PATTERN.test(trimmed)) {
    throw new Error(`Invalid parallel planId: '${String(planId)}'`);
  }
  return trimmed;
}

function sanitizeSegment(value: string): string {
  const cleaned = value
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "task";
}

function generatePlanId(requirementId: string): string {
  const safeReq = sanitizeSegment(requirementId).slice(0, 32);
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const rand = crypto.randomBytes(3).toString("hex");
  return `pp-${safeReq}-${stamp}-${rand}`;
}

export function parallelPlansDir(runsDir: string): string {
  return path.join(runsDir, ".parallel");
}

export function parallelPlanFilePath(runsDir: string, planId: string): string {
  return path.join(parallelPlansDir(runsDir), `${assertValidPlanId(planId)}.json`);
}

export function readParallelPlanRecord(filePath: string): ParallelPlanRecord | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as ParallelPlanRecord;
    if (!parsed || parsed.kind !== "ParallelPlanState" || !parsed.plan?.planId) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function listParallelPlansInRunsDir(
  runsDir: string,
  filter?: { factoryId?: string; projectId?: string }
): ParallelPlanRecord[] {
  const dir = parallelPlansDir(runsDir);
  if (!fs.existsSync(dir)) return [];
  const results: ParallelPlanRecord[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const rec = readParallelPlanRecord(path.join(dir, name));
    if (!rec) continue;
    if (filter?.factoryId && rec.plan.factoryId !== filter.factoryId) continue;
    if (filter?.projectId && rec.plan.projectId !== filter.projectId) continue;
    results.push(rec);
  }
  results.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return results;
}

function buildStateById(record: ParallelPlanRecord): Record<string, DagTaskStatus> {
  const stateById: Record<string, DagTaskStatus> = {};
  for (const node of record.plan.nodes) {
    stateById[node.id] = record.tasks[node.id]?.status ?? node.status ?? "pending";
  }
  return stateById;
}

function syncNodeStatuses(record: ParallelPlanRecord): void {
  for (const node of record.plan.nodes) {
    const task = record.tasks[node.id];
    if (task) {
      node.status = task.status;
      if (task.lockKeys) {
        node.lockKeys = [...task.lockKeys];
      }
    }
  }
}

async function resolveWorktreeHeadSha(worktreePath: string, ctx: GitExecContext): Promise<string | undefined> {
  const res = await execSilent({
    command: "git",
    args: ["rev-parse", "HEAD"],
    cwd: worktreePath,
    timeoutSec: 15,
    mode: ctx.silentExecMode ?? "node-hidden",
    pythonwPath: ctx.pythonwPath,
  });
  return res.exitCode === 0 ? res.stdout.trim() : undefined;
}

function mergedChecks<T extends { name: string }>(required: T[] = [], additional: T[] = []): T[] {
  const checks = new Map<string, T>();
  for (const check of [...required, ...additional]) {
    const prior = checks.get(check.name);
    if (prior && !isDeepStrictEqual(prior, check)) throw new Error("Cannot override project check " + check.name);
    checks.set(check.name, check);
  }
  return [...checks.values()];
}

export function createParallelApi(kernel: SoftwareFactoryKernel) {
  const versions = new WeakMap<ParallelPlanRecord, string>();

  function canCommit(factoryId: string) {
    return kernel.factories.getConfig(factoryId).config.runtime.commitMode === "commit";
  }

  function assertCurrent(file: string, record: ParallelPlanRecord) {
    const previous = versions.get(record);
    if (previous ? digest(readParallelPlanRecord(file)) !== previous : fs.existsSync(file)) {
      throw new Error("Concurrent parallel plan update. Reload the current plan.");
    }
  }

  function getFactoryInfo(factoryId?: string) {
    const summary = kernel.factories.get(factoryId);
    const configView = kernel.factories.getConfig(summary.id);
    return {
      summary,
      config: configView.config,
      gitCtx: {
        silentExecMode: configView.config.runtime.silentExecMode ?? "node-hidden",
        pythonwPath: configView.config.runtime.pythonwPath,
      } satisfies GitExecContext,
    };
  }

  function locatePlan(planId: string, factoryId?: string): {
    record: ParallelPlanRecord;
    filePath: string;
    factory: ReturnType<SoftwareFactoryKernel["factories"]["get"]>;
    gitCtx: GitExecContext;
  } {
    const safeId = assertValidPlanId(planId);
    const candidates = factoryId
      ? [kernel.factories.get(factoryId)]
      : kernel.factories.list().filter((f) => f.exists);

    for (const factory of candidates) {
      const filePath = parallelPlanFilePath(factory.runsDir, safeId);
      const record = readParallelPlanRecord(filePath);
      if (record) {
        let gitCtx: GitExecContext = { silentExecMode: "node-hidden" };
        try {
          const cfg = kernel.factories.getConfig(factory.id).config;
          gitCtx = {
            silentExecMode: cfg.runtime.silentExecMode ?? "node-hidden",
            pythonwPath: cfg.runtime.pythonwPath,
          };
        } catch {
          // Use default silent exec context
        }
        versions.set(record, digest(record));
        return { record, filePath, factory, gitCtx };
      }
    }
    throw new Error(`Parallel plan not found: ${safeId}`);
  }

  function savePlanRecord(filePath: string, record: ParallelPlanRecord): ParallelPlanRecord {
    const release = claim(filePath + ".write.lock");
    try {
      assertCurrent(filePath, record);
      record.updatedAt = new Date().toISOString();
      syncNodeStatuses(record);
      writeJsonAtomic(filePath, record);
      versions.set(record, digest(record));
      return record;
    } finally {
      release();
    }
  }

  function computeAggregatePlanStatus(record: ParallelPlanRecord): ParallelPlanStatus {
    if (record.status === "conflict_escalated" || record.conflict?.requiresHumanDecision) {
      return "conflict_escalated";
    }
    const statuses = Object.values(record.tasks).map((t) => t.status);
    if (statuses.includes("running") || Object.values(record.tasks).some(t => t.status === "blocked" && t.sessionId)) {
      return "running";
    }
    if (statuses.length > 0 && statuses.every((s) => s === "passed")) {
      return record.integration?.ok ? "integrated" : "ready_to_integrate";
    }
    const ready = getReadyTasks(record.plan, buildStateById(record));
    if (ready.length > 0) {
      return statuses.some((s) => s !== "pending") ? "running" : "planned";
    }
    if (statuses.some((s) => s === "rolled_back")) {
      return "rolled_back";
    }
    if (statuses.some((s) => s === "failed")) {
      return "failed";
    }
    return record.status;
  }

  function acquireTaskMutexes(
    lockManager: ScopeLockManager,
    planId: string,
    node: DagTaskNode,
    ttlMs: number
  ): string[] | null {
    const acquiredKeys: string[] = [];
    const keysToAcquire =
      node.lockKeys && node.lockKeys.length > 0
        ? node.lockKeys
        : [`parallel:${planId}:${node.id}`];

    for (const key of keysToAcquire) {
      const res = lockManager.acquireScopeLock({
        key,
        ownerRunId: planId,
        taskId: node.id,
        paths: node.allowedPaths ?? [],
        ttlMs,
      });
      if (!res.acquired) {
        lockManager.releaseOwnerLocks({ ownerRunId: planId, taskId: node.id });
        return null;
      }
      acquiredKeys.push(key);
    }
    return acquiredKeys;
  }

  async function refreshSession(task: ParallelTaskRuntime, { factory, record, gitCtx }: ReturnType<typeof locatePlan>) {
    if (!task.sessionId) return;
    if (!task.specPath && task.specId) task.specPath = kernel.factories.validateSpec(factory.id, task.specId).specPath;
    if (!task.specPath) return;
    const detail = await kernel.sessions.get(task.sessionId, factory.id, { skipExtras: true });
    const { state, receipt } = detail;
    if (state.status === "running" || state.status === "paused_for_approval" || state.status === "waiting_inputs") {
      task.wait = state.wait;
      return;
    }
    if (!receipt || state.status !== receipt.status) return;
    const config = loadFactoryConfig(factory.configPath, { homeDir: kernel.homeDir });
    const { spec, pipeline, project } = resolveEffectiveWorkOrder(task.specPath, config, factory);
    const { versions, gaps } = resolveInputs(spec, project);
    if (state.status !== "passed" || receipt.kind !== "RunReceipt" || receipt.evidence?.local !== "passed" ||
        [state, receipt].some(item => item.runId !== task.sessionId || item.factoryId !== factory.id ||
          item.specId !== spec.metadata.id || item.requirementId !== record.plan.requirementId ||
          item.projectId !== spec.project || item.workflowVersion !== state.workflowVersion) ||
        (task.specId && task.specId !== spec.metadata.id) || (spec.project && spec.project !== record.plan.projectId) ||
        path.resolve(task.specPath) !== state.specPath || state.configPath !== factory.configPath ||
        state.baseSha !== record.baseSha || state.targetRepo !== receipt.workspace.targetRepo ||
        fs.realpathSync(state.targetRepo) !== fs.realpathSync(record.repoPath) ||
        receipt.workspace.commitSha !== state.commitSha || receipt.workspace.worktreePath !== state.worktreePath ||
        receipt.workspace.worktreeBranch !== state.worktreeBranch || !isDeepStrictEqual(state.lastChecks, receipt.checks) ||
        !receipt.checks.length || receipt.checks.some(c => !c.passed) || detail.evidenceStale || gaps.length ||
        !isDeepStrictEqual(state.inputVersions, versions) || runSnapshot(state, spec, config, pipeline) !== state.inputDigest ||
        await resolveBase(record.repoPath, state.baseBranch, gitCtx) !== record.baseSha) {
      task.status = "failed";
      task.error = "Session failed, mismatched or stale. Check the original receipt before retrying.";
    } else {
      task.status = "passed";
      task.commitSha = state.commitSha ?? undefined;
      task.branch = state.worktreeBranch;
      task.worktreePath = state.worktreePath;
      delete task.error;
    }
    delete task.wait;
    task.finishedAt = receipt.finishedAt;
  }

  const parallel = {
    plan: async (input: CreateParallelPlanInput): Promise<CreateParallelPlanResult> => {
      const projectId = typeof input.projectId === "string" ? input.projectId.trim() : "";
      const requirementId = typeof input.requirementId === "string" ? input.requirementId.trim() : "";
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(projectId)) throw new Error("Invalid projectId for parallel plan");
      if (!requirementId) throw new Error("Missing requirementId for parallel plan");
      if (!Array.isArray(input.nodes) || input.nodes.length === 0) {
        throw new Error("Parallel plan requires a non-empty nodes array");
      }

      const { summary: factory, gitCtx } = getFactoryInfo(input.factoryId);
      let repoPath: string;
      let defaultBaseBranch = "HEAD";
      let projectRisk: RiskLevel | undefined;
      const standaloneRepo = !!input.repoPath && !findStructuredFileById(factory.projectsDir, projectId);

      if (standaloneRepo) {
        repoPath = path.resolve(input.repoPath!);
      } else {
        const proj = kernel.projects.get(projectId, factory.id);
        repoPath = input.repoPath
          ? path.resolve(input.repoPath)
          : path.isAbsolute(proj.config.target.repo)
            ? proj.config.target.repo
            : path.resolve(factory.rootDir, proj.config.target.repo);
        defaultBaseBranch = proj.config.target.baseBranch ?? "HEAD";
        projectRisk = proj.config.defaults?.riskLevel;
        if (proj.config.metadata.id !== projectId ||
            fs.realpathSync(repoPath) !== fs.realpathSync(path.resolve(factory.rootDir, proj.config.target.repo))) {
          throw new Error("Parallel plan does not match the registered project");
        }
      }

      const inspection = await inspectRepo(repoPath, gitCtx);
      if (!inspection.isGitRepo) {
        throw new Error(`Target repository is not a valid Git repo: ${repoPath}`);
      }
      const baseSha = input.baseSha
        ? await resolveBase(repoPath, input.baseSha, gitCtx)
        : await resolveBase(repoPath, defaultBaseBranch, gitCtx).catch(() => inspection.headSha);

      const planId = input.planId ? assertValidPlanId(input.planId) : generatePlanId(requirementId);
      const filePath = parallelPlanFilePath(factory.runsDir, planId);
      const nowIso = new Date().toISOString();

      const rawNodes: DagTaskNode[] = input.nodes.map((n) => ({
        id: n.id,
        ...(n.specId ? { specId: n.specId } : {}),
        ...(n.title ? { title: n.title } : {}),
        ...(n.role ? { role: n.role } : {}),
        dependsOn: [...(n.dependsOn ?? [])],
        ...(n.allowedPaths ? { allowedPaths: [...n.allowedPaths] } : {}),
        ...(n.forbiddenPaths ? { forbiddenPaths: [...n.forbiddenPaths] } : {}),
        ...(n.joinGate !== undefined ? { joinGate: n.joinGate } : {}),
        ...(n.failurePolicy ? { failurePolicy: n.failurePolicy } : {}),
        ...(n.estimatedDurationMs !== undefined ? { estimatedDurationMs: n.estimatedDurationMs } : {}),
        status: n.status ?? "pending",
        ...(n.lockKeys ? { lockKeys: [...n.lockKeys] } : {}),
      }));

      const initialValidation = validateDag(rawNodes);
      if (!initialValidation.valid) {
        throw new Error(`Invalid parallel DAG: ${initialValidation.errors.join("; ")}`);
      }

      const rawPlan: ParallelPlan = {
        planId,
        factoryId: factory.id,
        projectId,
        requirementId,
        baseSha,
        ...(input.integrationBranch ? { integrationBranch: input.integrationBranch } : {}),
        failurePolicy: input.failurePolicy ?? "isolate",
        nodes: rawNodes,
        createdAt: nowIso,
      };

      const overlapPolicy: ScopeOverlapPolicy = input.overlapPolicy ?? "auto_serialize";
      const overlapReport = detectScopeOverlaps(rawPlan.nodes);
      const resolution = resolveScopeOverlaps(rawPlan, overlapPolicy);
      const finalValidation = validateDag(resolution.plan.nodes);
      const criticalPath = annotateDagCriticalPath(resolution.plan.nodes);

      const inputById = new Map(input.nodes.map((n) => [n.id, n]));
      const tasks: Record<string, ParallelTaskRuntime> = {};
      for (const node of resolution.plan.nodes) {
        const orig = inputById.get(node.id);
        tasks[node.id] = {
          taskId: node.id,
          ...(node.specId ? { specId: node.specId } : {}),
          ...(node.title ? { title: node.title } : {}),
          ...(node.role ? { role: node.role } : {}),
          dependsOn: [...(node.dependsOn ?? [])],
          ...(node.allowedPaths ? { allowedPaths: [...node.allowedPaths] } : {}),
          ...(node.forbiddenPaths ? { forbiddenPaths: [...node.forbiddenPaths] } : {}),
          ...(node.joinGate !== undefined ? { joinGate: node.joinGate } : {}),
          ...(node.failurePolicy ? { failurePolicy: node.failurePolicy } : {}),
          ...(node.estimatedDurationMs !== undefined ? { estimatedDurationMs: node.estimatedDurationMs } : {}),
          ...(node.lockKeys ? { lockKeys: [...node.lockKeys] } : {}),
          status: node.status ?? "pending",
          ...(orig?.specPath ? { specPath: orig.specPath } : {}),
          ...(orig?.branch ? { branch: orig.branch } : {}),
          ...(orig?.worktreePath ? { worktreePath: orig.worktreePath } : {}),
          ...(orig?.commitSha ? { commitSha: orig.commitSha } : {}),
          ...(orig?.riskLevel ?? projectRisk ? { riskLevel: orig?.riskLevel ?? projectRisk } : {}),
        };
      }

      const record: ParallelPlanRecord = {
        apiVersion: "software-factory/v1",
        kind: "ParallelPlanState",
        plan: resolution.plan,
        status: "planned",
        overlapPolicy,
        overlaps: overlapReport.overlaps,
        addedEdges: resolution.addedEdges,
        lockKeysByTask: resolution.lockKeysByTask,
        validation: finalValidation,
        criticalPath,
        repoPath,
        ...(standaloneRepo ? { standaloneRepo } : {}),
        baseSha,
        tasks,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      savePlanRecord(filePath, record);
      kernel.eventBus.emit({
        factoryId: factory.id,
        type: "parallel.planned",
        payload: {
          planId,
          projectId,
          requirementId,
          taskCount: resolution.plan.nodes.length,
          overlapsCount: overlapReport.overlaps.length,
          overlapPolicy,
        },
      });

      return {
        plan: resolution.plan,
        overlaps: overlapReport.overlaps,
        validation: finalValidation,
        addedEdges: resolution.addedEdges,
        lockKeysByTask: resolution.lockKeysByTask,
        criticalPath,
        record,
      };
    },

    list: (factoryId?: string, projectId?: string): ParallelPlanRecord[] => {
      const factories = factoryId
        ? [kernel.factories.get(factoryId)]
        : kernel.factories.list().filter((f) => f.exists);
      const all: ParallelPlanRecord[] = [];
      for (const f of factories) {
        all.push(...listParallelPlansInRunsDir(f.runsDir, { factoryId: f.id, projectId }));
      }
      all.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      return all;
    },

    get: (planId: string, factoryId?: string): ParallelPlanRecord => {
      return locatePlan(planId, factoryId).record;
    },

    updateTask: (
      planId: string,
      taskId: string,
      patch: Partial<Pick<ParallelTaskRuntime, "status" | "branch" | "worktreePath" | "commitSha" | "specPath" | "error">>,
      factoryId?: string
    ): ParallelPlanRecord => {
      const loc = locatePlan(planId, factoryId);
      const task = loc.record.tasks[taskId];
      if (!task) {
        throw new Error(`Task '${taskId}' not found in parallel plan '${planId}'`);
      }
      Object.assign(task, patch);
      if (patch.status !== undefined) {
        loc.record.status = computeAggregatePlanStatus(loc.record);
      }
      savePlanRecord(loc.filePath, loc.record);
      kernel.eventBus.emit({
        factoryId: loc.factory.id,
        type: "parallel.task_updated",
        payload: { planId, taskId, status: task.status },
      });
      return loc.record;
    },

    step: async (
      planId: string,
      factoryId?: string,
      opts?: RunParallelPlanOptions
    ): Promise<StepParallelPlanResult> => {
      const loc = locatePlan(planId, factoryId);
      const { record, filePath, factory, gitCtx } = loc;

      const policy = kernel.factories.getConfig(factory.id).config.runtime;
      if (opts?.taskExecutor && policy.approvalMode) {
        throw new Error("Development checkpoint requires a registered work order.");
      }
      if (record.status === "conflict_escalated" || record.conflict?.requiresHumanDecision) {
        throw new Error(
          `Parallel plan '${planId}' has an escalated human merge conflict and cannot advance automatically.`
        );
      }

      if (Object.values(record.tasks).some(task => task.status === "running")) {
        return {
          record, dispatchedTaskIds: [], completedTaskIds: [], failedTaskIds: [], blockedTaskIds: [],
          deferredTaskIds: getReadyTasks(record.plan, buildStateById(record)).map(node => node.id), done: false,
        };
      }
      const allowCommit = policy.commitMode === "commit";

      if (opts?.retryFailedOrRolledBack) {
        for (const task of Object.values(record.tasks)) {
          if (task.status === "rolled_back" || task.status === "failed") {
            task.status = "pending";
            task.error = undefined;
          }
        }
        record.status = computeAggregatePlanStatus(record);
        savePlanRecord(filePath, record);
      }

      const completedTaskIds: string[] = [];
      const failedTaskIds: string[] = [];
      const blockedTaskIds: string[] = [];
      for (const task of Object.values(record.tasks)) {
        if (task.status !== "blocked" || !task.sessionId) continue;
        try {
          await refreshSession(task, loc);
        } catch {
          task.error = "Cannot verify the original session. Restore the required evidence.";
        }
        if (task.status === "blocked") blockedTaskIds.push(task.taskId);
        else if (task.status === "passed") completedTaskIds.push(task.taskId);
        else failedTaskIds.push(task.taskId);
      }
      const stateById = buildStateById(record);
      const readyNodes = getReadyTasks(record.plan, stateById);
      if (policy.approvalMode && readyNodes.length) {
        const { projectId, requirementId } = record.plan;
        const checkpoint = kernel.checkpoints.sync({ factoryId: factory.id, projectId, requirementId });
        if (checkpoint.state.current.development?.status !== "approved") {
          return { record, dispatchedTaskIds: [], completedTaskIds, failedTaskIds, blockedTaskIds,
            deferredTaskIds: readyNodes.map(node => node.id), done: false };
        }
      }
      const maxConcurrency = Math.max(1, opts?.maxConcurrency ?? 4);

      const lockManager = new ScopeLockManager(kernel.homeDir);
      const lockTtlMs = opts?.lockTtlMs ?? 5 * 60 * 1000;

      const ownerRunId = record.plan.planId + ":" + crypto.randomUUID();
      const dispatched: Array<{ node: DagTaskNode; task: ParallelTaskRuntime; keys: string[] }> = [];
      const deferredTaskIds: string[] = [];

      for (const node of readyNodes) {
        if (dispatched.length >= maxConcurrency) {
          deferredTaskIds.push(node.id);
          continue;
        }
        const task = record.tasks[node.id]!;
        const acquired = acquireTaskMutexes(lockManager, ownerRunId, node, lockTtlMs);
        if (!acquired) {
          deferredTaskIds.push(node.id);
          continue;
        }
        task.status = "running";
        task.startedAt = new Date().toISOString();
        task.error = undefined;
        dispatched.push({ node, task, keys: acquired });
      }

      if (dispatched.length > 0) {
        record.status = "running";
        try {
          savePlanRecord(filePath, record);
        } catch (error) {
          lockManager.releaseOwnerLocks(ownerRunId);
          throw error;
        }
      }

      await Promise.all(
        dispatched.map(async ({ node, task, keys }) => {
          let held = true;
          function renew() {
            try {
              held &&= keys.every(key => lockManager.renewScopeLock({ key, ownerRunId, taskId: node.id }).renewed);
            } catch { held = false; }
          }
          function checkLease() {
            renew();
            if (!held) throw new Error("Lost parallel task lease. Reconcile before retrying.");
            assertCurrent(filePath, record);
          }
          const timer = setInterval(renew, Math.max(1, Math.floor(lockTtlMs / 3)));
          try {
            checkLease();
            if (opts?.taskExecutor) {
              const safePlan = sanitizeSegment(record.plan.planId);
              const safeTask = sanitizeSegment(node.id);
              const branch = task.branch || `sf/parallel/${safePlan}/${safeTask}`;
              const worktreePath =
                task.worktreePath ||
                path.join(parallelPlansDir(factory.runsDir), safePlan, "worktrees", safeTask);

              if (opts.prepareWorktrees !== false && !fs.existsSync(worktreePath)) {
                await createWorktree(record.repoPath, record.baseSha, branch, worktreePath, gitCtx);
              }
              task.branch = branch;
              task.worktreePath = worktreePath;

              checkLease();
              const outcome = await opts.taskExecutor({
                plan: record.plan,
                node,
                task: { ...task },
                repoPath: record.repoPath,
                baseSha: record.baseSha,
                branch,
                worktreePath,
              });

              checkLease();
              if (outcome.branch) task.branch = outcome.branch;
              if (outcome.worktreePath) task.worktreePath = outcome.worktreePath;
              if (outcome.sessionId) task.sessionId = outcome.sessionId;
              if (outcome.error) task.error = outcome.error;

              const resolvedStatus: DagTaskStatus =
                outcome.status ?? (outcome.ok === false ? "failed" : "passed");
              task.status = resolvedStatus;

              if (outcome.commitSha) {
                task.commitSha = outcome.commitSha;
              } else if (allowCommit && resolvedStatus === "passed" && task.worktreePath && fs.existsSync(task.worktreePath) && canCommit(factory.id)) {
                checkLease();
                const autoCommit = await commitWorktree(
                  task.worktreePath,
                  `feat(${node.id}): parallel task completion`,
                  gitCtx
                );
                task.commitSha = autoCommit ?? (await resolveWorktreeHeadSha(task.worktreePath, gitCtx));
              }
            } else {
              let specPath = task.specPath;
              if (!specPath && task.specId) {
                try {
                  specPath = kernel.factories.validateSpec(factory.id, task.specId).specPath;
                } catch {
                  specPath = undefined;
                }
              }
              if (!specPath) {
                if (task.branch && task.commitSha) {
                  task.status = "passed";
                } else {
                  task.status = "failed";
                  task.error = `No specPath, specId, or taskExecutor configured for parallel task '${node.id}'`;
                }
              } else {
                if (policy.approvalMode) {
                  const { spec } = kernel.factories.resolveSpec(factory.id, specPath);
                  if (spec.project !== record.plan.projectId || spec.metadata.requirementId !== record.plan.requirementId ||
                      task.specId && task.specId !== spec.metadata.id) throw new Error("Parallel work order does not match checkpoint.");
                }
                const sessionRes = await kernel.sessions.start({
                  factoryId: factory.id,
                  specPath,
                  approve: opts?.approve,
                  wait: true,
                });
                task.specPath = specPath;
                task.sessionId = sessionRes.sessionId;
                if (sessionRes.receipt) {
                  task.branch = sessionRes.receipt.workspace.worktreeBranch || task.branch;
                  task.worktreePath = sessionRes.receipt.workspace.worktreePath || task.worktreePath;
                  task.commitSha = sessionRes.receipt.workspace.commitSha ?? task.commitSha;
                }
                if (sessionRes.status === "passed") {
                  task.status = "passed";
                } else if (sessionRes.status === "paused_for_approval" || sessionRes.status === "waiting_inputs") {
                  task.status = "blocked";
                  task.wait = sessionRes.receipt?.wait;
                  task.error = `Session '${sessionRes.sessionId}' paused with status '${sessionRes.status}'`;
                } else {
                  task.status = "failed";
                  task.error =
                    sessionRes.receipt?.nextAction ||
                    `Session '${sessionRes.sessionId}' ended with status '${sessionRes.status}'`;
                }
              }
            }
            checkLease();
          } catch (err) {
            task.status = "failed";
            task.error = err instanceof Error ? err.message : String(err);
          } finally {
            task.finishedAt = new Date().toISOString();
            clearInterval(timer);
            lockManager.releaseOwnerLocks({ ownerRunId, taskId: node.id });
            if (task.status === "passed") completedTaskIds.push(node.id);
            else if (task.status === "blocked") blockedTaskIds.push(node.id);
            else failedTaskIds.push(node.id);
          }
        })
      );

      record.status = computeAggregatePlanStatus(record);
      savePlanRecord(filePath, record);
      kernel.eventBus.emit({
        factoryId: factory.id,
        type: "parallel.task_updated",
        payload: {
          planId: record.plan.planId,
          dispatchedTaskIds: dispatched.map((d) => d.node.id),
          completedTaskIds,
          failedTaskIds,
          blockedTaskIds,
          status: record.status,
        },
      });

      const remainingReady = getReadyTasks(record.plan, buildStateById(record));
      const anyRunning = Object.values(record.tasks).some((t) => t.status === "running");
      const done = remainingReady.length === 0 && !anyRunning && blockedTaskIds.length === 0;

      return {
        record,
        dispatchedTaskIds: dispatched.map((d) => d.node.id),
        completedTaskIds,
        failedTaskIds,
        blockedTaskIds,
        deferredTaskIds,
        done,
      };
    },

    run: async (
      planId: string,
      factoryId?: string,
      opts?: RunParallelPlanOptions
    ): Promise<RunParallelPlanResult> => {
      const initial = locatePlan(planId, factoryId);
      const maxWaves = initial.record.plan.nodes.length + 4;
      let waves = 0;
      const completedTaskIds: string[] = [];
      const failedTaskIds: string[] = [];
      const blockedTaskIds: string[] = [];
      let lastRecord = initial.record;

      for (let i = 0; i < maxWaves; i++) {
        const stepRes = await parallel.step(planId, factoryId, {
          ...opts,
          // Only reset failed/rolled_back on the first wave if requested
          retryFailedOrRolledBack: i === 0 ? opts?.retryFailedOrRolledBack : false,
        });
        lastRecord = stepRes.record;
        if (stepRes.dispatchedTaskIds.length > 0) {
          waves += 1;
        }
        completedTaskIds.push(...stepRes.completedTaskIds);
        failedTaskIds.push(...stepRes.failedTaskIds);
        blockedTaskIds.push(...stepRes.blockedTaskIds);

        if (stepRes.done || stepRes.dispatchedTaskIds.length === 0) {
          break;
        }
      }

      let integration: IntegrationReceipt | undefined;
      if (opts?.autoIntegrate && lastRecord.status === "ready_to_integrate" && canCommit(initial.factory.id)) {
        integration = await parallel.integrate(planId, factoryId, opts.integrateOptions);
        lastRecord = locatePlan(planId, factoryId).record;
      }

      return {
        record: lastRecord,
        waves,
        completedTaskIds,
        failedTaskIds,
        blockedTaskIds,
        ...(integration ? { integration } : {}),
      };
    },

    integrate: async (
      planId: string,
      factoryId?: string,
      opts?: IntegrateParallelPlanOptions
    ): Promise<IntegrationReceipt> => {
      const loc = locatePlan(planId, factoryId);
      const { record, filePath, factory, gitCtx } = loc;

      if (!canCommit(factory.id)) throw new Error("Integration requires runtime.commitMode=commit");
      if (record.status === "conflict_escalated" && record.conflict?.requiresHumanDecision && !opts?.prepareFresh) {
        throw new Error(
          `Parallel plan '${planId}' has an unresolved escalate_human conflict on task '${record.conflict.taskId}'. Human decision or explicit rollback is required before re-integration.`
        );
      }

      function readProject() {
        const id = record.plan.projectId;
        if (record.standaloneRepo && !findStructuredFileById(factory.projectsDir, id)) return;
        const { config, summary } = kernel.projects.get(id, factory.id);
        const registered = parseStructuredFile(summary.projectPath) as ProjectConfig;
        for (const layer of ["deterministic", "holdout"] as const) {
          const trusted = [...registered.requiredGates?.[layer] ?? [], ...registered.defaults?.gates?.[layer] ?? []];
          if (config.requiredGates?.[layer]?.some(check => !trusted.some(candidate => isDeepStrictEqual(candidate, check)))) {
            throw new Error("Register all required integration checks in the factory project first");
          }
        }
        if (config.metadata.id !== id ||
            fs.realpathSync(path.resolve(factory.rootDir, config.target.repo)) !== fs.realpathSync(record.repoPath)) {
          throw new Error("Parallel plan does not match the registered project");
        }
        return config;
      }
      const project = readProject();
      const deterministicChecks = mergedChecks(project?.requiredGates?.deterministic, opts?.deterministicChecks);
      const holdoutChecks = mergedChecks<HoldoutCheck>(project?.requiredGates?.holdout, opts?.holdoutChecks);
      const gates = { deterministic: deterministicChecks, holdout: holdoutChecks };
      const { gaps, versions } = resolveInputs({ gates }, project);
      if (gaps.length) throw new Error("Missing or expired project check inputs");

      const coordinator = new IntegrationCoordinator({
        silentExecMode: opts?.silentExecMode ?? gitCtx.silentExecMode,
        pythonwPath: opts?.pythonwPath ?? gitCtx.pythonwPath,
        forbiddenPaths: opts?.forbiddenPaths,
        highRiskPaths: opts?.highRiskPaths,
        mechanicalFileThreshold: opts?.mechanicalFileThreshold,
        defaultTimeoutSec: opts?.defaultTimeoutSec,
      });

      const integrationTasks: IntegrationBranchTask[] = record.plan.nodes.map((node) => {
        const t = record.tasks[node.id]!;
        const status: IntegrationTaskStatus =
          t.status === "passed"
            ? "passed"
            : t.status === "rolled_back"
              ? "rolled_back"
              : "failed";
        return {
          taskId: node.id,
          ...(t.specId ? { specId: t.specId } : {}),
          branch: t.branch ?? "",
          ...(t.worktreePath ? { worktreePath: t.worktreePath } : {}),
          dependsOn: [...(node.dependsOn ?? [])],
          status,
          ...(t.commitSha ? { commitSha: t.commitSha } : {}),
          ...(t.allowedPaths ? { allowedPaths: t.allowedPaths } : {}),
          ...(t.forbiddenPaths ? { forbiddenPaths: t.forbiddenPaths } : {}),
          ...(t.riskLevel ? { riskLevel: t.riskLevel } : {}),
        };
      });

      const integrationRootDir =
        opts?.integrationRootDir ?? path.join(parallelPlansDir(factory.runsDir), record.plan.planId, "integration");

      const prepared =
        !opts?.prepareFresh &&
        record.integration?.integrationWorktree &&
        record.integration?.integrationBranch &&
        fs.existsSync(record.integration.integrationWorktree)
          ? {
              integrationBranch: record.integration.integrationBranch,
              integrationWorktree: record.integration.integrationWorktree,
              baseSha: record.baseSha,
            }
          : await coordinator.prepareIntegrationWorktree({
              repoPath: record.repoPath,
              baseSha: record.baseSha,
              requirementId: record.plan.requirementId,
              integrationRootDir,
              branchPrefix: opts?.branchPrefix,
              silentExecMode: opts?.silentExecMode ?? gitCtx.silentExecMode,
              pythonwPath: opts?.pythonwPath ?? gitCtx.pythonwPath,
            });

      const receipt = await coordinator.integrateBranches({
        repoPath: record.repoPath,
        baseSha: prepared.baseSha,
        requirementId: record.plan.requirementId,
        integrationRootDir,
        branchPrefix: opts?.branchPrefix,
        integrationBranch: prepared.integrationBranch,
        integrationWorktree: prepared.integrationWorktree,
        tasks: integrationTasks,
        forbiddenPaths: opts?.forbiddenPaths,
        highRiskPaths: opts?.highRiskPaths,
        mechanicalFileThreshold: opts?.mechanicalFileThreshold,
        qaRunner: opts?.qaRunner,
        deterministicChecks,
        holdoutChecks,
        holdoutDir: opts?.holdoutDir,
        reviewHook: opts?.reviewHook,
        defaultTimeoutSec: opts?.defaultTimeoutSec,
      });

      if (receipt.ok) {
        const current = readProject();
        const fresh = resolveInputs({ gates }, current);
        if (!canCommit(factory.id) || fresh.gaps.length || !isDeepStrictEqual(versions, fresh.versions) ||
            !isDeepStrictEqual(project?.requiredGates, current?.requiredGates)) {
          throw new Error("Integration policy or evidence changed during verification");
        }
      }
      record.integration = receipt;
      record.plan.integrationBranch = receipt.integrationBranch;

      if (receipt.status === "passed") {
        record.status = "integrated";
        record.conflict = undefined;
        savePlanRecord(filePath, record);
        kernel.eventBus.emit({
          factoryId: factory.id,
          type: "parallel.integrated",
          payload: {
            planId: record.plan.planId,
            integrationBranch: receipt.integrationBranch,
            mergedTaskIds: receipt.mergedTaskIds,
            headSha: receipt.integrationHeadSha,
          },
        });
        kernel.notifications.notify({
          category: "delivery_completed",
          kind: "delivery_completed",
          severity: "info",
          title: "Parallel integration passed",
          message: `Parallel plan '${record.plan.planId}' integrated ${receipt.mergedTaskIds.length} branch(es) into ${receipt.integrationBranch}.`,
          dedupeKey: `parallel-integrated:${factory.id}:${record.plan.planId}:${receipt.integrationHeadSha}`,
          factoryId: factory.id,
          projectId: record.plan.projectId,
          requirementId: record.plan.requirementId,
          source: "parallel_integrator",
          metadata: {
            planId: record.plan.planId,
            integrationBranch: receipt.integrationBranch,
            mergedTaskIds: receipt.mergedTaskIds,
          },
        });
      } else if (receipt.status === "conflict" && receipt.conflict) {
        record.conflict = receipt.conflict;
        if (receipt.conflict.classification === "escalate_human" || receipt.conflict.requiresHumanDecision) {
          record.status = "conflict_escalated";
          savePlanRecord(filePath, record);
          kernel.eventBus.emit({
            factoryId: factory.id,
            type: "parallel.conflict_escalated",
            payload: {
              planId: record.plan.planId,
              taskId: receipt.conflict.taskId,
              branch: receipt.conflict.branch,
              classification: receipt.conflict.classification,
              conflictingFiles: receipt.conflict.conflictingFiles,
              reasons: receipt.conflict.reasons,
            },
          });
          kernel.notifications.notify({
            category: "human_intervention_required",
            kind: "approval_required",
            severity: "critical",
            title: "Parallel merge conflict requires human decision",
            message: receipt.conflict.message,
            dedupeKey: `parallel-conflict:${factory.id}:${record.plan.planId}:${receipt.conflict.taskId}`,
            factoryId: factory.id,
            projectId: record.plan.projectId,
            requirementId: record.plan.requirementId,
            specId: receipt.conflict.specId,
            source: "parallel_integrator",
            metadata: {
              kind: "parallel_merge_conflict",
              planId: record.plan.planId,
              taskId: receipt.conflict.taskId,
              classification: receipt.conflict.classification,
              conflictingFiles: receipt.conflict.conflictingFiles,
              reasons: receipt.conflict.reasons,
            },
          });
        } else {
          record.status = "conflict";
          savePlanRecord(filePath, record);
        }
      } else {
        record.status = "qa_failed";
        record.conflict = undefined;
        savePlanRecord(filePath, record);
      }

      return receipt;
    },

    rollback: async (
      planId: string,
      failedTaskId: string,
      factoryId?: string,
      opts?: RollbackParallelPlanOptions
    ): Promise<RollbackParallelPlanResult> => {
      const loc = locatePlan(planId, factoryId);
      const { record, filePath, factory, gitCtx } = loc;

      if (!canCommit(factory.id)) throw new Error("Rollback requires runtime.commitMode=commit");
      if (!record.tasks[failedTaskId]) {
        throw new Error(`Task '${failedTaskId}' not found in parallel plan '${planId}'`);
      }

      const integrationTasks: IntegrationBranchTask[] = record.plan.nodes.map((node) => {
        const t = record.tasks[node.id]!;
        const status: IntegrationTaskStatus =
          t.status === "passed"
            ? "passed"
            : t.status === "rolled_back"
              ? "rolled_back"
              : "failed";
        return {
          taskId: node.id,
          ...(t.specId ? { specId: t.specId } : {}),
          branch: t.branch ?? "",
          ...(t.worktreePath ? { worktreePath: t.worktreePath } : {}),
          dependsOn: [...(node.dependsOn ?? [])],
          status,
          ...(t.commitSha ? { commitSha: t.commitSha } : {}),
          ...(t.allowedPaths ? { allowedPaths: t.allowedPaths } : {}),
          ...(t.forbiddenPaths ? { forbiddenPaths: t.forbiddenPaths } : {}),
          ...(t.riskLevel ? { riskLevel: t.riskLevel } : {}),
        };
      });

      const preserveWorktrees = opts?.preserveWorktrees !== false;
      let rb: RollbackBranchResult;

      if (record.integration?.integrationWorktree && fs.existsSync(record.integration.integrationWorktree)) {
        const coordinator = new IntegrationCoordinator({
          silentExecMode: opts?.silentExecMode ?? gitCtx.silentExecMode,
          pythonwPath: opts?.pythonwPath ?? gitCtx.pythonwPath,
          forbiddenPaths: opts?.forbiddenPaths,
          highRiskPaths: opts?.highRiskPaths,
          mechanicalFileThreshold: opts?.mechanicalFileThreshold,
        });

        rb = await coordinator.rollbackBranch({
          integrationWorktree: record.integration.integrationWorktree,
          baseSha: record.baseSha,
          tasks: integrationTasks,
          failedTaskId,
          preserveWorktrees,
          repoPath: record.repoPath,
          forbiddenPaths: opts?.forbiddenPaths,
          highRiskPaths: opts?.highRiskPaths,
          mechanicalFileThreshold: opts?.mechanicalFileThreshold,
        });
      } else {
        const dependents = getTransitiveDependents(record.plan.nodes, failedTaskId);
        const rolledBackTaskIds = [failedTaskId, ...dependents];
        const rolledBackSet = new Set(rolledBackTaskIds);
        const preservedTaskIds = record.plan.nodes
          .filter((n) => !rolledBackSet.has(n.id) && record.tasks[n.id]?.status === "passed")
          .map((n) => n.id);
        rb = {
          ok: true,
          rolledBackTaskIds,
          preservedTaskIds,
          newIntegrationHeadSha: record.baseSha,
        };
      }

      for (const tid of rb.rolledBackTaskIds) {
        const t = record.tasks[tid];
        if (t) {
          t.status = "rolled_back";
        }
      }

      if (record.integration) {
        record.integration = {
          ...record.integration,
          ok: false,
          integrationHeadSha: rb.newIntegrationHeadSha,
          mergedTaskIds: rb.preservedTaskIds,
          rolledBackTaskIds: rb.rolledBackTaskIds,
        };
      }

      record.rollbackHistory ??= [];
      record.rollbackHistory.push({
        failedTaskId,
        rolledBackTaskIds: rb.rolledBackTaskIds,
        preservedTaskIds: rb.preservedTaskIds,
        newIntegrationHeadSha: rb.newIntegrationHeadSha,
        at: new Date().toISOString(),
      });

      if (record.conflict && rb.rolledBackTaskIds.includes(record.conflict.taskId)) {
        record.conflict = undefined;
      }

      record.status = "rolled_back";
      savePlanRecord(filePath, record);
      kernel.eventBus.emit({
        factoryId: factory.id,
        type: "parallel.rolled_back",
        payload: {
          planId: record.plan.planId,
          failedTaskId,
          rolledBackTaskIds: rb.rolledBackTaskIds,
          preservedTaskIds: rb.preservedTaskIds,
          newIntegrationHeadSha: rb.newIntegrationHeadSha,
        },
      });

      return {
        ...rb,
        planId: record.plan.planId,
        failedTaskId,
        record,
      };
    },
  };

  return parallel;
}

export type ParallelServiceApi = ReturnType<typeof createParallelApi>;
