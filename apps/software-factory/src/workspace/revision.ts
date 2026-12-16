import fs from "node:fs";
import path from "node:path";
import { execSilent } from "../exec/silent-exec.js";
import { digest } from "../state/actions.js";
import type { RevisionRequest, RevisionSubject } from "../types.js";
import { sha256 } from "../verifier/evidence.js";

const fullSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export function revisionRequest(input: { baseSha?: unknown; headSha?: unknown; projectId?: unknown; unitId?: unknown }): RevisionRequest {
  const { baseSha, headSha } = input;
  if (typeof baseSha !== "string" || typeof headSha !== "string" || !fullSha.test(baseSha) ||
      !fullSha.test(headSha) || baseSha.length !== headSha.length) throw new Error("Two full Git commit SHAs are required");
  const scopeId = (id: unknown) => {
    if (id !== undefined && (typeof id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(id))) {
      throw new Error("Invalid verification scope");
    }
    return id;
  };
  return { baseSha, headSha, unitId: scopeId(input.unitId), projectId: scopeId(input.projectId) };
}

async function git(repo: string, signal: AbortSignal | undefined, ...args: string[]) {
  const env: Record<string, string | undefined> = Object.fromEntries(
    Object.keys(process.env).filter(k => k.startsWith("GIT_")).map(k => [k, undefined]));
  const res = await execSilent({
    cwd: repo, command: "git", args: ["-c", "core.fsmonitor=false", "-c", "core.autocrlf=false", ...args],
    env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_ALLOW_PROTOCOL: "file",
      GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    signal, timeoutSec: 60, killProcessGroup: true, mode: "node-hidden",
  });
  if (res.exitCode !== 0 || res.stoppedBy || res.timedOut || res.error) {
    throw new Error("Unable to verify local Git objects (" + args[0] + "). Check the pinned revisions and repository.");
  }
  return res.stdout;
}

export async function inspectRevision(repo: string, request: RevisionRequest, signal?: AbortSignal): Promise<RevisionSubject> {
  const target = revisionRequest(request);
  const { baseSha, headSha } = target;
  const root = fs.realpathSync.native(repo);
  // Git for Windows and Node may spell the same root differently (drive case and short names).
  if ((await git(root, signal, "rev-parse", "--is-inside-work-tree", "--show-prefix")).trim() !== "true") {
    throw new Error("Verification target must be the repository root");
  }
  for (const sha of new Set([baseSha, headSha])) {
    if ((await git(root, signal, "cat-file", "-t", sha)).trim() !== "commit") throw new Error("Expected a commit object");
  }
  // Renames are a deletion and an addition, so scope covers both paths. Never use the merge base here.
  const raw = await git(root, signal, "diff", "--raw", "--no-renames", "--no-abbrev", "--no-ext-diff",
    "--no-textconv", "-z", baseSha, headSha, "--");
  const records = raw.split("\0");
  if (records.pop() !== "" || records.length % 2) throw new Error("Incomplete Git comparison");
  const changes: [string, string][] = [];
  for (let i = 0; i < records.length; i += 2) {
    const meta = records[i]!;
    const file = records[i + 1]!;
    if (!/^:(?:100644|100755|000000) (?:100644|100755|000000) [a-f0-9]+ [a-f0-9]+ [AMD]$/.test(meta) ||
        !file || /[\\\x00-\x1f\x7f\ufffd]/.test(file) || file.split("/").some(part => !part || part === "." || part === "..")) {
      throw new Error("Unsupported file type or ambiguous path in verification target");
    }
    changes.push([file, meta]);
  }
  return { ...target, changedFiles: changes.map(([name]) => name), changeDigest: digest([root, baseSha, changes]) };
}

export async function revisionDiff(repo: string, revision: RevisionRequest, signal?: AbortSignal): Promise<string> {
  const { baseSha, headSha } = revisionRequest(revision);
  return git(repo, signal, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--binary",
    "--full-index", baseSha, headSha, "--");
}

// This checkout never registers a branch, remote, shared index or object alternate in either repository.
export async function checkoutRevision(repo: string, worktreePath: string, target: RevisionSubject, signal: AbortSignal) {
  const root = path.dirname(worktreePath);
  fs.mkdirSync(root, { mode: 0o700 });
  const owner = fs.lstatSync(root);
  const scratch = path.join(root, "scratch");
  const cleanup = () => {
    const st = fs.lstatSync(root, { throwIfNoEntry: false });
    if (st?.isDirectory() && st.dev === owner.dev && st.ino === owner.ino) fs.rmSync(root, { recursive: true, force: true });
  };
  try {
    fs.mkdirSync(scratch, { mode: 0o700 });
    fs.mkdirSync(worktreePath, { mode: 0o700 });
    const run = (...args: string[]) => git(worktreePath, signal, ...args);
    const { baseSha, headSha } = revisionRequest(target);
    await run("init", "--quiet", "--template=", "--object-format=" + (headSha.length === 40 ? "sha1" : "sha256"));
    await run("fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--depth=1", "--", fs.realpathSync(repo),
      ...new Set([baseSha, headSha]));
    await run("checkout", "--quiet", "--detach", headSha);
    const index = () => sha256(fs.readFileSync(path.join(worktreePath, ".git", "index")));
    const before = index();
    const assertClean = async () => {
      if ((await run("rev-parse", "--verify", "HEAD")).trim() !== headSha ||
          await run("status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching") ||
          before !== index()) throw new Error("Verification checkout or index changed");
    };
    await assertClean();
    return { scratch: fs.realpathSync(scratch), assertClean, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
