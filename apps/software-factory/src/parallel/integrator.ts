import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execShellSilent, execSilent } from "../exec/silent-exec.js";
import type {
  DeterministicCheck,
  HoldoutCheck,
  RiskLevel,
  SilentExecMode,
} from "../types.js";
import {
  createWorktree,
  getCommittedChangedFiles,
  inspectRepo,
  removeWorktree,
  resolveBase,
  type GitExecContext,
} from "../workspace/git-worktree.js";
import { matchesGlob, normalizePosixPath } from "../workspace/scope.js";

export type IntegrationTaskStatus = "passed" | "failed" | "rolled_back";

export interface IntegrationBranchTask {
  taskId: string;
  specId?: string;
  branch: string;
  worktreePath?: string;
  dependsOn?: string[];
  status: IntegrationTaskStatus;
  commitSha?: string;
  allowedPaths?: string[];
  forbiddenPaths?: string[];
  riskLevel?: RiskLevel;
}

export type ConflictClassification = "mechanical_resolvable" | "escalate_human";

export interface ConflictRecord {
  taskId: string;
  specId?: string;
  branch: string;
  conflictingFiles: string[];
  classification: ConflictClassification;
  requiresHumanDecision: boolean;
  reasons: string[];
  forbiddenMatchedFiles: string[];
  highRiskMatchedFiles: string[];
  abortedCleanly: boolean;
  message: string;
}

export interface PrepareIntegrationWorktreeOptions {
  repoPath: string;
  baseSha: string;
  requirementId: string;
  integrationRootDir: string;
  branchPrefix?: string;
  silentExecMode?: SilentExecMode;
  pythonwPath?: string;
}

export interface PreparedIntegrationWorktree {
  integrationBranch: string;
  integrationWorktree: string;
  baseSha: string;
}

export interface MergeBranchOptions {
  integrationWorktree: string;
  task: IntegrationBranchTask;
  forbiddenPaths?: string[];
  highRiskPaths?: string[];
  mechanicalFileThreshold?: number;
  silentExecMode?: SilentExecMode;
  pythonwPath?: string;
}

export interface MergeBranchResult {
  ok: boolean;
  taskId: string;
  branch: string;
  mergedSha?: string;
  conflict?: ConflictRecord;
}

export interface PostIntegrationQaCheckResult {
  layer: "deterministic" | "holdout" | "review" | "custom";
  name: string;
  passed: boolean;
  exitCode?: number;
  durationMs?: number;
  timedOut?: boolean;
  summary: string;
}

export interface PostIntegrationReviewResult {
  approved: boolean;
  summary: string;
  blockers?: string[];
}

export interface PostIntegrationQaResult {
  passed: boolean;
  summary: string;
  checks: PostIntegrationQaCheckResult[];
  review?: PostIntegrationReviewResult;
}

export interface PostIntegrationQaContext {
  requirementId: string;
  baseSha: string;
  integrationBranch: string;
  integrationWorktree: string;
  integrationHeadSha: string;
  mergedTaskIds: string[];
  tasks: IntegrationBranchTask[];
  changedFiles: string[];
}

export type PostIntegrationQaRunner = (
  ctx: PostIntegrationQaContext
) =>
  | Promise<{
      passed: boolean;
      summary?: string;
      checks?: PostIntegrationQaCheckResult[];
      review?: PostIntegrationReviewResult;
    }>
  | {
      passed: boolean;
      summary?: string;
      checks?: PostIntegrationQaCheckResult[];
      review?: PostIntegrationReviewResult;
    };

export type PostIntegrationReviewHook = (ctx: {
  requirementId: string;
  baseSha: string;
  integrationBranch: string;
  integrationWorktree: string;
  integrationHeadSha: string;
  mergedTaskIds: string[];
  changedFiles: string[];
}) => Promise<PostIntegrationReviewResult> | PostIntegrationReviewResult;

export interface IntegrateBranchesOptions {
  repoPath: string;
  baseSha: string;
  requirementId: string;
  integrationRootDir: string;
  branchPrefix?: string;
  /** Optional pre-created integration branch/worktree to reuse instead of creating a fresh one. */
  integrationBranch?: string;
  integrationWorktree?: string;
  tasks: IntegrationBranchTask[];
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

export type IntegrationStatus = "passed" | "conflict" | "qa_failed";

export interface IntegrationReceipt {
  ok: boolean;
  status: IntegrationStatus;
  requirementId: string;
  baseSha: string;
  integrationBranch: string;
  integrationWorktree: string;
  integrationHeadSha: string;
  mergedTaskIds: string[];
  rolledBackTaskIds: string[];
  conflict?: ConflictRecord;
  qaResult?: PostIntegrationQaResult;
  createdAt: string;
}

export interface RollbackBranchOptions {
  integrationWorktree: string;
  baseSha: string;
  tasks: IntegrationBranchTask[];
  failedTaskId: string;
  preserveWorktrees?: boolean;
  repoPath?: string;
  forbiddenPaths?: string[];
  highRiskPaths?: string[];
  mechanicalFileThreshold?: number;
  silentExecMode?: SilentExecMode;
  pythonwPath?: string;
}

export interface RollbackBranchResult {
  ok: boolean;
  rolledBackTaskIds: string[];
  preservedTaskIds: string[];
  newIntegrationHeadSha: string;
  conflict?: ConflictRecord;
}

export interface CleanupIntegrationWorktreeOptions {
  repoPath: string;
  integrationWorktree: string;
  deleteBranch?: boolean;
  integrationBranch?: string;
  silentExecMode?: SilentExecMode;
  pythonwPath?: string;
}

export interface CleanupIntegrationWorktreeResult {
  removedWorktree: boolean;
  deletedBranch: boolean;
  integrationWorktree: string;
  integrationBranch?: string;
}

export interface IntegrationCoordinatorOptions {
  silentExecMode?: SilentExecMode;
  pythonwPath?: string;
  forbiddenPaths?: string[];
  highRiskPaths?: string[];
  mechanicalFileThreshold?: number;
  defaultTimeoutSec?: number;
}

export const DEFAULT_MECHANICAL_FILE_THRESHOLD = 5;

export const DEFAULT_HIGH_RISK_PATHS: readonly string[] = [
  ".github/**",
  ".agents/**",
  ".harness/**",
  "**/.env*",
  "**/security/**",
  "**/governance/**",
  "**/*.pem",
  "**/*.key",
  "AGENTS.md",
  "CONTRIBUTING.md",
  "CODEOWNERS",
  ".github/CODEOWNERS",
];

function makeGitCtx(opts?: {
  silentExecMode?: SilentExecMode;
  pythonwPath?: string;
}): GitExecContext {
  return {
    silentExecMode: opts?.silentExecMode ?? "node-hidden",
    pythonwPath: opts?.pythonwPath,
  };
}

async function runGitInDir(
  args: string[],
  cwd: string,
  ctx?: GitExecContext
) {
  return execSilent({
    command: "git",
    args,
    cwd,
    timeoutSec: 60,
    mode: ctx?.silentExecMode ?? "node-hidden",
    pythonwPath: ctx?.pythonwPath,
  });
}

function sanitizeBranchSegment(value: string): string {
  const cleaned = value
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "req";
}

function normalizeBranchPrefix(prefix: string): string {
  const trimmed = prefix.trim().replace(/^\/+/, "");
  if (!trimmed) return "sf/integrate/";
  return trimmed.endsWith("/") ? trimmed : `${trimmed}/`;
}

function makeUniqueStamp(): string {
  const ts = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const rand = crypto.randomBytes(3).toString("hex");
  return `${ts}-${rand}`;
}

function matchesPatternOrPrefix(filePath: string, pattern: string): boolean {
  const file = normalizePosixPath(filePath);
  const pat = normalizePosixPath(pattern);
  if (!file || !pat) return false;
  if (pat.endsWith("/")) {
    return matchesGlob(file, `${pat}**`);
  }
  if (matchesGlob(file, pat)) {
    return true;
  }
  if (!/[*?[\]{}]/.test(pat) && file.startsWith(`${pat}/`)) {
    return true;
  }
  return false;
}

function findMatchingFiles(
  files: readonly string[],
  patterns: readonly string[]
): string[] {
  if (patterns.length === 0) return [];
  const matched: string[] = [];
  for (const file of files) {
    if (patterns.some((pat) => matchesPatternOrPrefix(file, pat))) {
      matched.push(file);
    }
  }
  return matched;
}

/**
 * Computes deterministic topological order for integration tasks using Kahn's algorithm.
 * Unknown external dependency IDs not present in `tasks` are treated as already satisfied.
 */
export function computeTopologicalOrder(
  tasks: readonly IntegrationBranchTask[]
): IntegrationBranchTask[] {
  const byId = new Map<string, IntegrationBranchTask>();
  const indexById = new Map<string, number>();

  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i]!;
    if (!task.taskId || !task.taskId.trim()) {
      throw new Error("Integration task must have a non-empty taskId.");
    }
    if (byId.has(task.taskId)) {
      throw new Error(`Duplicate integration taskId: ${task.taskId}`);
    }
    byId.set(task.taskId, task);
    indexById.set(task.taskId, i);
  }

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const task of tasks) {
    inDegree.set(task.taskId, 0);
    dependents.set(task.taskId, []);
  }

  for (const task of tasks) {
    const uniqueDeps = new Set(task.dependsOn ?? []);
    for (const depId of uniqueDeps) {
      if (depId === task.taskId) {
        throw new Error(`Self-dependency detected on task '${task.taskId}'.`);
      }
      if (!byId.has(depId)) continue;
      inDegree.set(task.taskId, (inDegree.get(task.taskId) ?? 0) + 1);
      dependents.get(depId)!.push(task.taskId);
    }
  }

  const queue: string[] = [];
  for (const task of tasks) {
    if ((inDegree.get(task.taskId) ?? 0) === 0) {
      queue.push(task.taskId);
    }
  }

  const ordered: IntegrationBranchTask[] = [];
  while (queue.length > 0) {
    queue.sort((a, b) => (indexById.get(a) ?? 0) - (indexById.get(b) ?? 0));
    const currentId = queue.shift()!;
    ordered.push(byId.get(currentId)!);
    for (const depTaskId of dependents.get(currentId) ?? []) {
      const nextDeg = (inDegree.get(depTaskId) ?? 0) - 1;
      inDegree.set(depTaskId, nextDeg);
      if (nextDeg === 0) {
        queue.push(depTaskId);
      }
    }
  }

  if (ordered.length !== tasks.length) {
    const remaining = tasks
      .map((t) => t.taskId)
      .filter((id) => !ordered.some((o) => o.taskId === id));
    throw new Error(
      `Dependency cycle detected among integration tasks: ${remaining.join(", ")}`
    );
  }

  return ordered;
}

/**
 * Computes the transitive dependent closure starting from `rootTaskIds`.
 * The returned array preserves root tasks first, followed by dependents in topological order.
 */
export function computeRollbackClosure(
  tasks: readonly IntegrationBranchTask[],
  rootTaskIds: string | readonly string[]
): string[] {
  const roots = Array.isArray(rootTaskIds) ? rootTaskIds : [rootTaskIds];
  const byId = new Map(tasks.map((t) => [t.taskId, t]));
  const dependents = new Map<string, string[]>();
  for (const task of tasks) {
    for (const depId of task.dependsOn ?? []) {
      const list = dependents.get(depId) ?? [];
      list.push(task.taskId);
      dependents.set(depId, list);
    }
  }

  const visited = new Set<string>();
  const queue: string[] = [];
  for (const id of roots) {
    if (!visited.has(id)) {
      visited.add(id);
      queue.push(id);
    }
  }

  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const next of dependents.get(cur) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }

  try {
    const topo = computeTopologicalOrder(tasks);
    const ordered: string[] = [];
    for (const root of roots) {
      if (visited.has(root) && !ordered.includes(root)) {
        ordered.push(root);
      }
    }
    for (const task of topo) {
      if (visited.has(task.taskId) && !ordered.includes(task.taskId)) {
        ordered.push(task.taskId);
      }
    }
    for (const id of visited) {
      if (!byId.has(id) && !ordered.includes(id)) {
        ordered.push(id);
      }
    }
    return ordered;
  } catch {
    return Array.from(visited);
  }
}

/**
 * Classifies a merge conflict as either `mechanical_resolvable` or `escalate_human`.
 */
export function classifyConflict(params: {
  task: IntegrationBranchTask;
  conflictingFiles: readonly string[];
  forbiddenPaths?: readonly string[];
  highRiskPaths?: readonly string[];
  mechanicalFileThreshold?: number;
  abortedCleanly: boolean;
  rawError?: string;
}): ConflictRecord {
  const normalizedFiles = Array.from(
    new Set(params.conflictingFiles.map((f) => normalizePosixPath(f)).filter(Boolean))
  ).sort();

  const forbiddenPatterns = [
    ...(params.forbiddenPaths ?? []),
    ...(params.task.forbiddenPaths ?? []),
  ];
  const highRiskPatterns = [
    ...DEFAULT_HIGH_RISK_PATHS,
    ...(params.highRiskPaths ?? []),
  ];
  const threshold = params.mechanicalFileThreshold ?? DEFAULT_MECHANICAL_FILE_THRESHOLD;

  const forbiddenMatchedFiles = findMatchingFiles(normalizedFiles, forbiddenPatterns);
  const highRiskMatchedFiles = findMatchingFiles(normalizedFiles, highRiskPatterns);

  const reasons: string[] = [];
  if (forbiddenMatchedFiles.length > 0) {
    reasons.push(
      `Conflict touches forbidden paths: ${forbiddenMatchedFiles.join(", ")}`
    );
  }
  if (highRiskMatchedFiles.length > 0) {
    reasons.push(
      `Conflict touches high-risk/governance/security paths: ${highRiskMatchedFiles.join(", ")}`
    );
  }
  if (normalizedFiles.length > threshold) {
    reasons.push(
      `Conflict spans ${normalizedFiles.length} files (exceeds mechanical threshold of ${threshold})`
    );
  }
  if (params.task.riskLevel === "red") {
    reasons.push(`Task '${params.task.taskId}' has riskLevel=red`);
  }
  if (normalizedFiles.length === 0) {
    reasons.push(
      params.rawError
        ? `Merge failed without unmerged file markers: ${params.rawError}`
        : "Merge failed without unmerged file markers"
    );
  }
  if (!params.abortedCleanly) {
    reasons.push("Failed to abort partial merge cleanly");
  }

  const escalate = reasons.length > 0;
  const classification: ConflictClassification = escalate
    ? "escalate_human"
    : "mechanical_resolvable";

  const message = escalate
    ? `Merge conflict on branch '${params.task.branch}' requires human decision: ${reasons.join("; ")}`
    : `Mechanical conflict on branch '${params.task.branch}' (${normalizedFiles.join(", ")}) eligible for isolated conflict-resolver retry.`;

  return {
    taskId: params.task.taskId,
    ...(params.task.specId ? { specId: params.task.specId } : {}),
    branch: params.task.branch,
    conflictingFiles: normalizedFiles,
    classification,
    requiresHumanDecision: escalate,
    reasons,
    forbiddenMatchedFiles,
    highRiskMatchedFiles,
    abortedCleanly: params.abortedCleanly,
    message,
  };
}

async function getHeadSha(cwd: string, ctx: GitExecContext): Promise<string> {
  const res = await runGitInDir(["rev-parse", "HEAD"], cwd, ctx);
  if (res.exitCode !== 0) {
    throw new Error(`Failed to resolve HEAD in ${cwd}: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

async function resolveMergeTarget(
  worktreePath: string,
  task: IntegrationBranchTask,
  ctx: GitExecContext
): Promise<string> {
  if (task.branch) {
    const branchCheck = await runGitInDir(
      ["rev-parse", "--verify", "--end-of-options", `${task.branch}^{commit}`],
      worktreePath,
      ctx
    );
    if (branchCheck.exitCode === 0) {
      return task.branch;
    }
  }
  if (task.commitSha) {
    const shaCheck = await runGitInDir(
      ["rev-parse", "--verify", "--end-of-options", `${task.commitSha}^{commit}`],
      worktreePath,
      ctx
    );
    if (shaCheck.exitCode === 0) {
      return task.commitSha;
    }
  }
  return task.branch || task.commitSha || "";
}

async function collectConflictingFiles(
  worktreePath: string,
  ctx: GitExecContext
): Promise<string[]> {
  const diffRes = await runGitInDir(
    ["diff", "--name-only", "--diff-filter=U"],
    worktreePath,
    ctx
  );
  const files = new Set<string>();
  if (diffRes.exitCode === 0) {
    for (const line of diffRes.stdout.split(/\r?\n/)) {
      const normalized = normalizePosixPath(line.trim());
      if (normalized) files.add(normalized);
    }
  }

  // Also check porcelain unmerged codes (UU, AA, DD, AU, UA, DU, UD) in case of delete/modify conflicts.
  const statusRes = await runGitInDir(
    ["status", "--porcelain", "-uall"],
    worktreePath,
    ctx
  );
  if (statusRes.exitCode === 0) {
    const unmergedCodes = new Set(["UU", "AA", "DD", "AU", "UA", "DU", "UD"]);
    for (const line of statusRes.stdout.split(/\r?\n/)) {
      if (line.length < 4) continue;
      const code = line.slice(0, 2);
      if (!unmergedCodes.has(code)) continue;
      const rawPath = line.slice(3).trim();
      const arrowIdx = rawPath.indexOf(" -> ");
      const target = arrowIdx >= 0 ? rawPath.slice(arrowIdx + 4) : rawPath;
      const cleaned = normalizePosixPath(target.replace(/^"|"$/g, ""));
      if (cleaned) files.add(cleaned);
    }
  }

  return Array.from(files).sort();
}

async function abortMergeIfInProgress(
  worktreePath: string,
  ctx: GitExecContext
): Promise<boolean> {
  const mergeHeadRes = await runGitInDir(
    ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
    worktreePath,
    ctx
  );
  if (mergeHeadRes.exitCode !== 0) {
    return true;
  }
  const abortRes = await runGitInDir(["merge", "--abort"], worktreePath, ctx);
  if (abortRes.exitCode === 0) {
    return true;
  }
  const resetRes = await runGitInDir(["reset", "--merge"], worktreePath, ctx);
  return resetRes.exitCode === 0;
}

/**
 * Creates an isolated integration branch `sf/integrate/<safeReqId>-<stamp>` from verified `baseSha`
 * and attaches an isolated Git worktree via `git worktree add` (Windows zero-popup).
 */
export async function prepareIntegrationWorktree(
  opts: PrepareIntegrationWorktreeOptions
): Promise<PreparedIntegrationWorktree> {
  const gitCtx = makeGitCtx(opts);
  const inspection = await inspectRepo(opts.repoPath, gitCtx);
  if (!inspection.isGitRepo) {
    throw new Error(`Target repository is not a valid Git repo: ${opts.repoPath}`);
  }

  const resolvedBaseSha = await resolveBase(opts.repoPath, opts.baseSha, gitCtx);
  const safeReqId = sanitizeBranchSegment(opts.requirementId);
  const prefix = normalizeBranchPrefix(opts.branchPrefix ?? "sf/integrate/");
  const stamp = makeUniqueStamp();
  const integrationBranch = `${prefix}${safeReqId}-${stamp}`;
  const integrationWorktree = path.resolve(
    opts.integrationRootDir,
    `${safeReqId}-${stamp}`
  );

  fs.mkdirSync(opts.integrationRootDir, { recursive: true });
  await createWorktree(
    opts.repoPath,
    resolvedBaseSha,
    integrationBranch,
    integrationWorktree,
    gitCtx
  );

  return {
    integrationBranch,
    integrationWorktree,
    baseSha: resolvedBaseSha,
  };
}

/**
 * Merges a single branch into `integrationWorktree`.
 * On conflict, collects unmerged files (`git diff --name-only --diff-filter=U`), cleanly aborts
 * the partial merge (`git merge --abort`), and classifies the conflict.
 */
export async function mergeBranchIntoIntegration(
  opts: MergeBranchOptions
): Promise<MergeBranchResult> {
  const gitCtx = makeGitCtx(opts);
  const mergeRef = await resolveMergeTarget(opts.integrationWorktree, opts.task, gitCtx);
  const commitMsg = `integrate(${opts.task.taskId}): merge ${opts.task.branch}`;

  const mergeRes = await runGitInDir(
    ["merge", "--no-ff", "-m", commitMsg, mergeRef],
    opts.integrationWorktree,
    gitCtx
  );

  if (mergeRes.exitCode === 0 && !mergeRes.timedOut) {
    const mergedSha = await getHeadSha(opts.integrationWorktree, gitCtx);
    return {
      ok: true,
      taskId: opts.task.taskId,
      branch: opts.task.branch,
      mergedSha,
    };
  }

  const conflictingFiles = await collectConflictingFiles(
    opts.integrationWorktree,
    gitCtx
  );
  const abortedCleanly = await abortMergeIfInProgress(opts.integrationWorktree, gitCtx);
  const rawError = (mergeRes.stderr || mergeRes.stdout || mergeRes.error || "").trim();

  const conflict = classifyConflict({
    task: opts.task,
    conflictingFiles,
    forbiddenPaths: opts.forbiddenPaths,
    highRiskPaths: opts.highRiskPaths,
    mechanicalFileThreshold: opts.mechanicalFileThreshold,
    abortedCleanly,
    rawError,
  });

  return {
    ok: false,
    taskId: opts.task.taskId,
    branch: opts.task.branch,
    conflict,
  };
}

function summarizeCommandOutput(stdout: string, stderr: string, timedOut: boolean): string {
  if (timedOut) return "Check timed out.";
  const lines = `${stderr}\n${stdout}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.slice(-6).join(" | ").slice(0, 400) || "Command failed with non-zero exit code.";
}

/**
 * Executes post-integration QA gates (`qaRunner`, deterministic checks, holdout checks, and/or
 * independent review hook) against the merged integration worktree.
 */
export async function runPostIntegrationQa(
  opts: {
    requirementId: string;
    baseSha: string;
    integrationBranch: string;
    integrationWorktree: string;
    integrationHeadSha: string;
    mergedTaskIds: string[];
    tasks: IntegrationBranchTask[];
    qaRunner?: PostIntegrationQaRunner;
    deterministicChecks?: DeterministicCheck[];
    holdoutChecks?: Array<Pick<HoldoutCheck, "name" | "type" | "command" | "timeoutSec">>;
    holdoutDir?: string;
    reviewHook?: PostIntegrationReviewHook;
    defaultTimeoutSec?: number;
    silentExecMode?: SilentExecMode;
    pythonwPath?: string;
  }
): Promise<PostIntegrationQaResult> {
  const gitCtx = makeGitCtx(opts);
  const changedFiles = await getCommittedChangedFiles(
    opts.integrationWorktree,
    opts.baseSha,
    gitCtx
  );
  const checks: PostIntegrationQaCheckResult[] = [];
  let reviewResult: PostIntegrationReviewResult | undefined;

  const timeoutDefault = opts.defaultTimeoutSec ?? 120;
  const execMode = opts.silentExecMode ?? "node-hidden";

  for (const det of opts.deterministicChecks ?? []) {
    const blocked = det.requires?.filter(name => !checks.some(c => c.layer === "deterministic" && c.name === name && c.passed));
    if (blocked?.length) {
      checks.push({ layer: "deterministic", name: det.name, passed: false, exitCode: -1, summary: "Blocked by " + blocked.join(", ") });
      continue;
    }
    const cwd = det.cwd
      ? path.resolve(opts.integrationWorktree, det.cwd)
      : opts.integrationWorktree;
    const res = await execShellSilent(det.command, {
      cwd,
      timeoutSec: det.timeoutSec ?? timeoutDefault,
      mode: execMode,
      pythonwPath: opts.pythonwPath,
    });
    const passed = !res.timedOut && res.exitCode === 0;
    checks.push({
      layer: "deterministic",
      name: det.name,
      passed,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      timedOut: res.timedOut,
      summary: passed ? "PASS" : summarizeCommandOutput(res.stdout, res.stderr, res.timedOut),
    });
  }

  for (const holdout of opts.holdoutChecks ?? []) {
    if (holdout.type !== "command" || !holdout.command) {
      checks.push({
        layer: "holdout",
        name: holdout.name,
        passed: false,
        exitCode: 1,
        summary: `Unsupported holdout check type '${holdout.type}' in post-integration QA.`,
      });
      continue;
    }
    const holdoutBase = opts.holdoutDir ?? opts.integrationWorktree;
    const cmd = holdout.command
      .replace(/\{\{worktree\}\}/g, opts.integrationWorktree)
      .replace(/\{\{holdoutDir\}\}/g, holdoutBase)
      .replace(/\{\{requirementId\}\}/g, opts.requirementId);
    const res = await execShellSilent(cmd, {
      cwd: fs.existsSync(holdoutBase) ? holdoutBase : opts.integrationWorktree,
      timeoutSec: holdout.timeoutSec ?? timeoutDefault,
      mode: execMode,
      pythonwPath: opts.pythonwPath,
    });
    const passed = !res.timedOut && res.exitCode === 0;
    checks.push({
      layer: "holdout",
      name: holdout.name,
      passed,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      timedOut: res.timedOut,
      summary: passed
        ? "PASS"
        : res.timedOut
          ? `Holdout '${holdout.name}' timed out.`
          : "Holdout assertion failed.",
    });
  }

  if (opts.reviewHook) {
    const hookRes = await opts.reviewHook({
      requirementId: opts.requirementId,
      baseSha: opts.baseSha,
      integrationBranch: opts.integrationBranch,
      integrationWorktree: opts.integrationWorktree,
      integrationHeadSha: opts.integrationHeadSha,
      mergedTaskIds: opts.mergedTaskIds,
      changedFiles,
    });
    reviewResult = hookRes;
    checks.push({
      layer: "review",
      name: "independent-review",
      passed: hookRes.approved,
      summary: hookRes.summary,
    });
  }

  let runnerPassed = true;
  let runnerSummary = "";
  if (opts.qaRunner) {
    const customRes = await opts.qaRunner({
      requirementId: opts.requirementId,
      baseSha: opts.baseSha,
      integrationBranch: opts.integrationBranch,
      integrationWorktree: opts.integrationWorktree,
      integrationHeadSha: opts.integrationHeadSha,
      mergedTaskIds: opts.mergedTaskIds,
      tasks: opts.tasks,
      changedFiles,
    });
    runnerPassed = customRes.passed;
    if (customRes.summary) runnerSummary = customRes.summary;
    if (customRes.checks) {
      checks.push(...customRes.checks);
    } else {
      checks.push({
        layer: "custom",
        name: "qa-runner",
        passed: customRes.passed,
        summary: customRes.summary ?? (customRes.passed ? "PASS" : "QA runner failed"),
      });
    }
    if (customRes.review) {
      reviewResult = customRes.review;
    }
  }

  const allChecksPassed = checks.length > 0 && checks.every(c => c.passed === true && !c.timedOut && (c.exitCode ?? 0) === 0);
  const passed = runnerPassed && allChecksPassed && (reviewResult ? reviewResult.approved : true);
  const failedNames = checks.filter((c) => !c.passed).map((c) => c.name);
  const summary =
    checks.length === 0
      ? "Missing post-integration QA evidence."
      : runnerSummary || (passed
        ? `Post-integration QA passed (${checks.length} check(s)).`
        : `Post-integration QA failed on: ${failedNames.join(", ") || "qa-runner"}`);

  return {
    passed,
    summary,
    checks,
    ...(reviewResult ? { review: reviewResult } : {}),
  };
}

/**
 * Integrates all eligible `status === "passed"` branches in topological order into an isolated
 * integration worktree, detects/classifies/aborts on conflict, and runs the post-integration QA gate.
 */
export async function integrateBranches(
  opts: IntegrateBranchesOptions
): Promise<IntegrationReceipt> {
  const gitCtx = makeGitCtx(opts);
  const orderedTasks = computeTopologicalOrder(opts.tasks);

  const nonPassedRoots = orderedTasks
    .filter((t) => t.status !== "passed")
    .map((t) => t.taskId);
  const blockedClosure = new Set(
    nonPassedRoots.length > 0 ? computeRollbackClosure(orderedTasks, nonPassedRoots) : []
  );

  const rolledBackTaskIds = orderedTasks
    .filter((t) => t.status === "rolled_back" || (blockedClosure.has(t.taskId) && t.status !== "failed"))
    .map((t) => t.taskId);

  const eligibleTasks = orderedTasks.filter(
    (t) => t.status === "passed" && !blockedClosure.has(t.taskId)
  );

  const prepared =
    opts.integrationWorktree && opts.integrationBranch
      ? {
          integrationBranch: opts.integrationBranch,
          integrationWorktree: opts.integrationWorktree,
          baseSha: await resolveBase(opts.repoPath, opts.baseSha, gitCtx),
        }
      : await prepareIntegrationWorktree({
          repoPath: opts.repoPath,
          baseSha: opts.baseSha,
          requirementId: opts.requirementId,
          integrationRootDir: opts.integrationRootDir,
          branchPrefix: opts.branchPrefix,
          silentExecMode: opts.silentExecMode,
          pythonwPath: opts.pythonwPath,
        });

  let integrationHeadSha = await getHeadSha(prepared.integrationWorktree, gitCtx);
  const mergedTaskIds: string[] = [];

  for (const task of eligibleTasks) {
    const mergeRes = await mergeBranchIntoIntegration({
      integrationWorktree: prepared.integrationWorktree,
      task,
      forbiddenPaths: opts.forbiddenPaths,
      highRiskPaths: opts.highRiskPaths,
      mechanicalFileThreshold: opts.mechanicalFileThreshold,
      silentExecMode: opts.silentExecMode,
      pythonwPath: opts.pythonwPath,
    });

    if (!mergeRes.ok) {
      return {
        ok: false,
        status: "conflict",
        requirementId: opts.requirementId,
        baseSha: prepared.baseSha,
        integrationBranch: prepared.integrationBranch,
        integrationWorktree: prepared.integrationWorktree,
        integrationHeadSha,
        mergedTaskIds,
        rolledBackTaskIds,
        conflict: mergeRes.conflict,
        createdAt: new Date().toISOString(),
      };
    }

    if (mergeRes.mergedSha) {
      integrationHeadSha = mergeRes.mergedSha;
    }
    mergedTaskIds.push(task.taskId);
  }

  const qaResult = await runPostIntegrationQa({
    requirementId: opts.requirementId,
    baseSha: prepared.baseSha,
    integrationBranch: prepared.integrationBranch,
    integrationWorktree: prepared.integrationWorktree,
    integrationHeadSha,
    mergedTaskIds,
    tasks: orderedTasks,
    qaRunner: opts.qaRunner,
    deterministicChecks: opts.deterministicChecks,
    holdoutChecks: opts.holdoutChecks,
    holdoutDir: opts.holdoutDir,
    reviewHook: opts.reviewHook,
    defaultTimeoutSec: opts.defaultTimeoutSec,
    silentExecMode: opts.silentExecMode,
    pythonwPath: opts.pythonwPath,
  });

  return {
    ok: qaResult.passed,
    status: qaResult.passed ? "passed" : "qa_failed",
    requirementId: opts.requirementId,
    baseSha: prepared.baseSha,
    integrationBranch: prepared.integrationBranch,
    integrationWorktree: prepared.integrationWorktree,
    integrationHeadSha,
    mergedTaskIds,
    rolledBackTaskIds,
    qaResult,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Selectively rolls back `failedTaskId` and all of its transitive dependents from `integrationWorktree`
 * by resetting cleanly to `baseSha` and re-merging ONLY the remaining `passed` tasks outside the
 * failed closure. Preserves all unrelated passed sibling branches and their worktrees.
 */
export async function rollbackBranch(
  opts: RollbackBranchOptions
): Promise<RollbackBranchResult> {
  const gitCtx = makeGitCtx(opts);
  const orderedTasks = computeTopologicalOrder(opts.tasks);
  const rolledBackTaskIds = computeRollbackClosure(orderedTasks, opts.failedTaskId);
  const rolledBackSet = new Set(rolledBackTaskIds);

  const nonPassedOther = orderedTasks
    .filter((t) => !rolledBackSet.has(t.taskId) && t.status !== "passed")
    .map((t) => t.taskId);
  const excludedClosure = new Set([
    ...rolledBackTaskIds,
    ...(nonPassedOther.length > 0
      ? computeRollbackClosure(orderedTasks, nonPassedOther)
      : []),
  ]);

  const preservedTasks = orderedTasks.filter(
    (t) => t.status === "passed" && !excludedClosure.has(t.taskId)
  );

  await abortMergeIfInProgress(opts.integrationWorktree, gitCtx);
  const resolvedBaseSha = await resolveBase(opts.integrationWorktree, opts.baseSha, gitCtx);

  const resetRes = await runGitInDir(
    ["reset", "--hard", resolvedBaseSha],
    opts.integrationWorktree,
    gitCtx
  );
  if (resetRes.exitCode !== 0) {
    throw new Error(
      `Failed to reset integration worktree to ${resolvedBaseSha}: ${resetRes.stderr || resetRes.stdout}`
    );
  }
  await runGitInDir(["clean", "-fd"], opts.integrationWorktree, gitCtx);

  const preservedTaskIds: string[] = [];
  for (const task of preservedTasks) {
    const mergeRes = await mergeBranchIntoIntegration({
      integrationWorktree: opts.integrationWorktree,
      task,
      forbiddenPaths: opts.forbiddenPaths,
      highRiskPaths: opts.highRiskPaths,
      mechanicalFileThreshold: opts.mechanicalFileThreshold,
      silentExecMode: opts.silentExecMode,
      pythonwPath: opts.pythonwPath,
    });
    if (!mergeRes.ok) {
      const headSha = await getHeadSha(opts.integrationWorktree, gitCtx);
      return {
        ok: false,
        rolledBackTaskIds,
        preservedTaskIds,
        newIntegrationHeadSha: headSha,
        conflict: mergeRes.conflict,
      };
    }
    preservedTaskIds.push(task.taskId);
  }

  // Only clean up rolled-back worktrees if explicitly requested (`preserveWorktrees === false`);
  // unrelated passed sibling branches & worktrees are ALWAYS preserved.
  if (opts.preserveWorktrees === false && opts.repoPath) {
    for (const task of orderedTasks) {
      if (rolledBackSet.has(task.taskId) && task.worktreePath) {
        await removeWorktree(opts.repoPath, task.worktreePath, task.branch, false, gitCtx);
      }
    }
  }

  const newIntegrationHeadSha = await getHeadSha(opts.integrationWorktree, gitCtx);
  return {
    ok: true,
    rolledBackTaskIds,
    preservedTaskIds,
    newIntegrationHeadSha,
  };
}

/**
 * Removes an integration worktree and optionally deletes the integration branch.
 */
export async function cleanupIntegrationWorktree(
  opts: CleanupIntegrationWorktreeOptions
): Promise<CleanupIntegrationWorktreeResult> {
  const gitCtx = makeGitCtx(opts);
  let branchName = opts.integrationBranch;

  if (opts.deleteBranch && !branchName && fs.existsSync(opts.integrationWorktree)) {
    const branchRes = await runGitInDir(
      ["rev-parse", "--abbrev-ref", "HEAD"],
      opts.integrationWorktree,
      gitCtx
    );
    const detected = branchRes.exitCode === 0 ? branchRes.stdout.trim() : "";
    if (detected && detected !== "HEAD") {
      branchName = detected;
    }
  }

  const hadWorktree = fs.existsSync(opts.integrationWorktree);
  await removeWorktree(
    opts.repoPath,
    opts.integrationWorktree,
    branchName,
    Boolean(opts.deleteBranch && branchName),
    gitCtx
  );

  return {
    removedWorktree: hadWorktree && !fs.existsSync(opts.integrationWorktree),
    deletedBranch: Boolean(opts.deleteBranch && branchName),
    integrationWorktree: opts.integrationWorktree,
    ...(branchName ? { integrationBranch: branchName } : {}),
  };
}

/**
 * Stateful facade coordinating parallel branch integration, conflict classification,
 * selective branch rollback, and post-integration QA verification.
 */
export class IntegrationCoordinator {
  private readonly defaults: IntegrationCoordinatorOptions;

  constructor(defaults: IntegrationCoordinatorOptions = {}) {
    this.defaults = defaults;
  }

  prepareIntegrationWorktree(
    opts: PrepareIntegrationWorktreeOptions
  ): Promise<PreparedIntegrationWorktree> {
    return prepareIntegrationWorktree({
      silentExecMode: this.defaults.silentExecMode,
      pythonwPath: this.defaults.pythonwPath,
      ...opts,
    });
  }

  mergeBranchIntoIntegration(opts: MergeBranchOptions): Promise<MergeBranchResult> {
    return mergeBranchIntoIntegration({
      silentExecMode: this.defaults.silentExecMode,
      pythonwPath: this.defaults.pythonwPath,
      forbiddenPaths: this.defaults.forbiddenPaths,
      highRiskPaths: this.defaults.highRiskPaths,
      mechanicalFileThreshold: this.defaults.mechanicalFileThreshold,
      ...opts,
    });
  }

  integrateBranches(opts: IntegrateBranchesOptions): Promise<IntegrationReceipt> {
    return integrateBranches({
      silentExecMode: this.defaults.silentExecMode,
      pythonwPath: this.defaults.pythonwPath,
      forbiddenPaths: this.defaults.forbiddenPaths,
      highRiskPaths: this.defaults.highRiskPaths,
      mechanicalFileThreshold: this.defaults.mechanicalFileThreshold,
      defaultTimeoutSec: this.defaults.defaultTimeoutSec,
      ...opts,
    });
  }

  rollbackBranch(opts: RollbackBranchOptions): Promise<RollbackBranchResult> {
    return rollbackBranch({
      silentExecMode: this.defaults.silentExecMode,
      pythonwPath: this.defaults.pythonwPath,
      forbiddenPaths: this.defaults.forbiddenPaths,
      highRiskPaths: this.defaults.highRiskPaths,
      mechanicalFileThreshold: this.defaults.mechanicalFileThreshold,
      ...opts,
    });
  }

  cleanupIntegrationWorktree(
    opts: CleanupIntegrationWorktreeOptions
  ): Promise<CleanupIntegrationWorktreeResult> {
    return cleanupIntegrationWorktree({
      silentExecMode: this.defaults.silentExecMode,
      pythonwPath: this.defaults.pythonwPath,
      ...opts,
    });
  }
}
