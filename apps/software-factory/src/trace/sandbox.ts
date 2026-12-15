import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSilent } from "../exec/silent-exec.js";
import type { RunState } from "../types.js";
import { inspectRepo, removeWorktree, resolveBase, type GitExecContext } from "../workspace/git-worktree.js";
import { safeTraceId } from "./model.js";

export interface SandboxReplayOptions {
  runDir: string;
  authorized: boolean;
  targetRepo?: string;
  baseSha?: string;
  tempRootDir?: string;
  gitContext?: GitExecContext;
}

export interface SandboxReplayHandle {
  sandbox: true;
  authorized: true;
  sandboxDir: string;
  runId: string;
  baseSha: string;
  targetRepo: string;
  commitMode: "verify-only";
  externalSideEffectsBlocked: true;
  blockedOperations: readonly ["commit", "push", "deploy", "external_side_effect"];
  createdAt: string;
  cleanup: () => Promise<void>;
}

const sandboxTempRoots = new Map<string, { tempRoot: string; targetRepo: string; gitContext?: GitExecContext }>();

function assertAuthorized(authorized: unknown): asserts authorized is true {
  if (authorized !== true) {
    throw new Error(
      "Unauthorized sandbox replay: explicit { authorized: true } is required; default replay is read-only.",
    );
  }
}

function normalizeOptions(
  runDirOrOptions: string | SandboxReplayOptions,
  maybeOptions?: Omit<SandboxReplayOptions, "runDir">,
): SandboxReplayOptions {
  if (typeof runDirOrOptions === "string") {
    return {
      runDir: runDirOrOptions,
      authorized: Boolean(maybeOptions?.authorized),
      ...maybeOptions,
    };
  }
  return runDirOrOptions;
}

function readRunStateForSandbox(runDir: string): RunState {
  const resolved = path.resolve(runDir);
  const statePath = path.join(resolved, "state.json");
  if (!fs.existsSync(statePath) || !fs.lstatSync(statePath).isFile()) {
    throw new Error(`Run state not found for sandbox replay: ${statePath}`);
  }
  const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as RunState;
  if (typeof state.runId !== "string" || !state.runId || safeTraceId(state.runId) !== state.runId) {
    throw new Error("Invalid runId in run state");
  }
  return state;
}

/**
 * Prepares an isolated temporary git worktree at the run's baseSha in `verify-only` mode.
 * Enforces an explicit `{ authorized: true }` safety gate before touching the filesystem or git.
 */
export async function prepareSandboxReplay(options: SandboxReplayOptions): Promise<SandboxReplayHandle>;
export async function prepareSandboxReplay(
  runDir: string,
  options: Omit<SandboxReplayOptions, "runDir">,
): Promise<SandboxReplayHandle>;
export async function prepareSandboxReplay(
  runDirOrOptions: string | SandboxReplayOptions,
  maybeOptions?: Omit<SandboxReplayOptions, "runDir">,
): Promise<SandboxReplayHandle> {
  const opts = normalizeOptions(runDirOrOptions, maybeOptions);
  assertAuthorized(opts.authorized);

  const state = readRunStateForSandbox(opts.runDir);
  const targetRepo = path.resolve(opts.targetRepo ?? state.targetRepo);
  if (!targetRepo || !fs.existsSync(targetRepo)) {
    throw new Error("Target repository does not exist for sandbox replay");
  }

  const inspection = await inspectRepo(targetRepo, opts.gitContext);
  if (!inspection.isGitRepo) {
    throw new Error("Target repository is not a git repository");
  }

  const baseRef = opts.baseSha ?? state.baseSha ?? state.baseBranch ?? "HEAD";
  const resolvedBaseSha = await resolveBase(targetRepo, baseRef, opts.gitContext);

  const tempBase = opts.tempRootDir ? path.resolve(opts.tempRootDir) : os.tmpdir();
  fs.mkdirSync(tempBase, { recursive: true });
  const tempRoot = fs.mkdtempSync(path.join(tempBase, "sf-sandbox-"));
  const sandboxDir = path.join(tempRoot, "worktree");

  const addRes = await execSilent({
    command: "git",
    args: ["worktree", "add", "--detach", sandboxDir, resolvedBaseSha],
    cwd: targetRepo,
    timeoutSec: 60,
    mode: opts.gitContext?.silentExecMode ?? "node-hidden",
    pythonwPath: opts.gitContext?.pythonwPath,
  });

  if (addRes.exitCode !== 0) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    throw new Error(`Failed to create sandbox worktree at ${resolvedBaseSha}: ${addRes.stderr || addRes.stdout}`);
  }

  const resolvedSandboxDir = path.resolve(sandboxDir);
  sandboxTempRoots.set(resolvedSandboxDir, {
    tempRoot,
    targetRepo,
    gitContext: opts.gitContext,
  });

  const handle: SandboxReplayHandle = {
    sandbox: true,
    authorized: true,
    sandboxDir: resolvedSandboxDir,
    runId: state.runId,
    baseSha: resolvedBaseSha,
    targetRepo,
    commitMode: "verify-only",
    externalSideEffectsBlocked: true,
    blockedOperations: ["commit", "push", "deploy", "external_side_effect"],
    createdAt: new Date().toISOString(),
    cleanup: () => cleanupSandboxReplay(handle, opts.gitContext),
  };

  return handle;
}

/**
 * Safely tears down a sandbox worktree created by `prepareSandboxReplay` and deletes its temp directory.
 */
export async function cleanupSandboxReplay(
  target: SandboxReplayHandle | string,
  gitContext?: GitExecContext,
): Promise<void> {
  const sandboxDir = path.resolve(typeof target === "string" ? target : target.sandboxDir);
  const tracked = sandboxTempRoots.get(sandboxDir);
  const repoPath = typeof target === "string" ? tracked?.targetRepo : target.targetRepo;
  const ctx = gitContext ?? tracked?.gitContext;

  try {
    if (repoPath && fs.existsSync(repoPath)) {
      await removeWorktree(repoPath, sandboxDir, undefined, false, ctx);
    } else if (fs.existsSync(sandboxDir)) {
      fs.rmSync(sandboxDir, { recursive: true, force: true });
    }
  } finally {
    const tempRoot = tracked?.tempRoot;
    sandboxTempRoots.delete(sandboxDir);
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }
}
