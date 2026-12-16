import fs from "node:fs";
import path from "node:path";
import { ReviewEvidenceError } from "../adapters/review.js";
import { snapshotFile } from "./snapshot-file.js";
import { execSilent } from "../exec/silent-exec.js";
import type { SilentExecMode } from "../types.js";
import { normalizePosixPath } from "./scope.js";

export interface GitExecContext {
  silentExecMode?: SilentExecMode;
  pythonwPath?: string;
}

async function runGit(args: string[], cwd: string, ctx?: GitExecContext) {
  return execSilent({
    command: "git",
    ...(["status", "diff", "ls-files"].includes(args[0]!) && { env: { GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" } }),
    args,
    cwd,
    timeoutSec: 60,
    mode: ctx?.silentExecMode ?? "node-hidden",
    pythonwPath: ctx?.pythonwPath,
  });
}

export interface RepoInspection {
  isGitRepo: boolean;
  currentBranch: string;
  headSha: string;
  isDirty: boolean;
}

export async function inspectRepo(repoPath: string, ctx?: GitExecContext): Promise<RepoInspection> {
  const inside = await runGit(["rev-parse", "--is-inside-work-tree"], repoPath, ctx);
  if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
    return { isGitRepo: false, currentBranch: "", headSha: "", isDirty: false };
  }
  const [branchRes, headRes, statusRes] = await Promise.all([
    runGit(["rev-parse", "--abbrev-ref", "HEAD"], repoPath, ctx),
    runGit(["rev-parse", "HEAD"], repoPath, ctx),
    runGit(["status", "--porcelain"], repoPath, ctx),
  ]);
  return {
    isGitRepo: true,
    currentBranch: branchRes.stdout.trim() || "HEAD",
    headSha: headRes.stdout.trim(),
    isDirty: statusRes.stdout.trim().length > 0,
  };
}

export async function resolveBase(repo: string, ref: string, ctx?: GitExecContext): Promise<string> {
  const result = await runGit(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], repo, ctx);
  if (result.exitCode !== 0) throw new Error("Cannot resolve Git base revision");
  return result.stdout.trim();
}

export async function createWorktree(
  repoPath: string,
  baseBranch: string,
  branchName: string,
  worktreePath: string,
  ctx?: GitExecContext
): Promise<void> {
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  const res = await runGit(
    ["worktree", "add", "-b", branchName, worktreePath, baseBranch],
    repoPath,
    ctx
  );
  if (res.exitCode !== 0) {
    throw new Error(`Failed to create git worktree (${branchName} from ${baseBranch}): ${res.stderr || res.stdout}`);
  }
}

export async function removeWorktree(
  repoPath: string,
  worktreePath: string,
  branchName?: string,
  deleteBranch = false,
  ctx?: GitExecContext
): Promise<void> {
  if (fs.existsSync(worktreePath)) {
    const res = await runGit(["worktree", "remove", "--force", worktreePath], repoPath, ctx);
    if (res.exitCode !== 0) {
      fs.rmSync(worktreePath, { recursive: true, force: true });
      await runGit(["worktree", "prune"], repoPath, ctx);
    }
  } else {
    await runGit(["worktree", "prune"], repoPath, ctx);
  }
  if (deleteBranch && branchName) {
    await runGit(["branch", "-D", branchName], repoPath, ctx);
  }
}

export async function getChangedFiles(worktreePath: string, ctx?: GitExecContext): Promise<string[]> {
  const statusRes = await runGit(["status", "--porcelain=v1", "--no-renames", "-z", "-uall"], worktreePath, ctx);
  if (statusRes.exitCode !== 0 || statusRes.stoppedBy) throw new Error("Unable to read worktree status");
  const files = statusRes.stdout.split("\0").filter(Boolean).map(line => {
    const file = line.slice(3);
    if (!file || /[\\\x00-\x1f\x7f\ufffd]/.test(file)) throw new Error("Ambiguous Git file name");
    return file;
  });
  return [...new Set(files)].sort();
}

export async function getWorktreeDiff(worktreePath: string, maxChars = 24000, ctx?: GitExecContext, scope?: string[]): Promise<string> {
  if (scope && !scope.length) return "";
  const paths = scope?.map(file => ":(literal)" + file) ?? [];
  const tracked = await runGit(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--binary", "--full-index", "HEAD", "--", ...paths], worktreePath, ctx);
  const untracked = await runGit(["ls-files", "-z", "--others", "--exclude-standard"], worktreePath, ctx);
  if (tracked.exitCode || tracked.stoppedBy || untracked.exitCode || untracked.stoppedBy) throw new Error("Incomplete worktree diff");
  const sections = tracked.stdout ? [tracked.stdout] : [];
  for (const rel of untracked.stdout.split("\0").filter(Boolean)) {
    if (scope && !scope.includes(rel)) throw new ReviewEvidenceError("stale_snapshot");
    const data = snapshotFile(worktreePath, rel);
    if (!data) throw new Error("Missing untracked file");
    sections.push(`--- /dev/null\n+++ b/${rel}\n${data.content}`);
  }
  const combined = sections.join("\n\n");
  if (combined.length > maxChars) {
    return `${combined.slice(0, maxChars)}\n... [truncated ${combined.length - maxChars} chars]`;
  }
  return combined;
}

export async function commitWorktree(
  worktreePath: string,
  message: string,
  ctx?: GitExecContext
): Promise<string | null> {
  const changed = await getChangedFiles(worktreePath, ctx);
  if (changed.length === 0) {
    return null;
  }
  const addRes = await runGit(["add", "-A"], worktreePath, ctx);
  if (addRes.exitCode !== 0) {
    throw new Error(`git add failed: ${addRes.stderr}`);
  }
  const commitRes = await runGit(
    ["commit", "-m", message],
    worktreePath,
    ctx
  );
  if (commitRes.exitCode !== 0) {
    throw new Error(`git commit failed: ${commitRes.stderr || commitRes.stdout}`);
  }
  const head = await runGit(["rev-parse", "HEAD"], worktreePath, ctx);
  return head.exitCode === 0 ? head.stdout.trim() : null;
}

export async function getCommittedChangedFiles(
  worktreePath: string,
  baseBranch: string,
  ctx?: GitExecContext
): Promise<string[]> {
  const res = await runGit(["diff", "--name-only", "-z", "--no-renames", `${baseBranch}...HEAD`], worktreePath, ctx);
  if (res.exitCode !== 0) return [];
  return res.stdout
    .split("\0")
    .map(normalizePosixPath)
    .filter(Boolean)
    .sort();
}
