import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execSilent } from "../exec/silent-exec.js";
import { inside, toolchain } from "../onboarding/trial.js";
import { runCheckCommand } from "../verifier/verifier.js";
import { flowDigest, selectFlowCheck } from "./compiler.js";
import type { FlowContext } from "./context.js";
import type { FlowAttempt, FlowNode, FlowResult, FlowRun } from "./types.js";

const gitEnv = {
  GIT_ALLOW_PROTOCOL: "file", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_OPTIONAL_LOCKS: "0",
};

export function sourceRevision(repo: string, branch = "HEAD"): string | undefined {
  const result = spawnSync("git", ["rev-parse", "--verify", "--end-of-options", branch + "^{commit}"], {
    cwd: repo, windowsHide: true, encoding: "utf8", timeout: 10_000,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...gitEnv },
  });
  const sha = result.stdout?.trim();
  return result.status === 0 && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha) ? sha : undefined;
}

/** Seal only this work order's private verifier. Never publish its paths or source text. */
export function holdoutDigest(root: string, specId: string): string | undefined {
  const base = path.join(root, "holdout");
  const dir = path.join(base, specId);
  if (!fs.existsSync(dir)) return;
  if (!fs.lstatSync(base).isDirectory() || !fs.lstatSync(dir).isDirectory()) {
    throw new Error("Invalid holdout directory");
  }
  const hash = createHash("sha256");
  function visit(current: string) {
    for (const name of fs.readdirSync(current).sort()) {
      const file = path.join(current, name);
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) visit(file);
      else if (stat.isFile()) {
        hash.update(JSON.stringify([path.relative(dir, file), stat.mode, stat.size])).update(fs.readFileSync(file));
      } else throw new Error("Unsupported holdout entry");
    }
  }
  visit(dir);
  return hash.digest("hex");
}

function owner(run: FlowRun) {
  return flowDigest([run.factoryId, run.projectId, run.rootRunId, run.plan.planDigest, run.plan.sourceRevision]);
}

export function workspaceCurrent(homeDir: string, run: FlowRun): boolean {
  const repo = path.join(homeDir, "checkouts", run.rootRunId);
  try {
    if (!fs.lstatSync(repo).isDirectory() || !fs.lstatSync(path.join(repo, ".git")).isDirectory() ||
        fs.readFileSync(path.join(repo, ".git", "sf-owner"), "utf8") !== owner(run) ||
        sourceRevision(repo) !== run.plan.sourceRevision) return false;
    const status = spawnSync("git", ["-c", "core.fsmonitor=false", "status", "--porcelain=v1", "--untracked-files=all"], {
      cwd: repo, windowsHide: true, encoding: "utf8", timeout: 10_000,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...gitEnv },
    });
    return status.status === 0 && !status.stdout;
  } catch {
    return false;
  }
}

export function checkEvidenceValid(runsDir: string, run: FlowRun, node: FlowNode, attempt: FlowAttempt) {
  if (!/^check-[a-f0-9]{64}$/.test(attempt.evidenceRef ?? "")) return false;
  try {
    const file = path.join(runsDir, ".compositions", run.rootRunId, "evidence", attempt.evidenceRef + ".json");
    if (!fs.lstatSync(file).isFile()) return false;
    const receipt = JSON.parse(fs.readFileSync(file, "utf8"));
    return "check-" + flowDigest(receipt) === attempt.evidenceRef && receipt.rootRunId === run.rootRunId &&
      receipt.nodePath === node.nodePath && receipt.attempt === attempt.attempt &&
      receipt.inputDigest === attempt.inputDigest && receipt.exitCode === 0 && receipt.timedOut === false;
  } catch {
    return false;
  }
}

function unavailable(code: string, nextAction: string, status: FlowResult["status"] = "failed"): FlowResult {
  return { status, issue: { code, nextAction, owner: "project" } };
}

function privateDirectory(dir: string) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error("Invalid verification directory");
}

function checkEnvironment(repo: string, home: string) {
  const env: Record<string, string | undefined> = Object.fromEntries(Object.keys(process.env).map(k => [k, undefined]));
  return Object.assign(env, {
    ...gitEnv, PATH: toolchain(repo).path, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
    TMPDIR: home, TEMP: home, TMP: home, CI: "true", COREPACK_ENABLE_NETWORK: "0", YARN_ENABLE_NETWORK: "0",
    npm_config_offline: "true", npm_config_audit: "false", npm_config_fund: "false",
  });
}

/** A private, detached checkout of exactly one local revision. No shared Git index or remote. */
async function checkout(ctx: FlowContext, run: FlowRun, env: ReturnType<typeof checkEnvironment>, signal: AbortSignal) {
  const checkouts = path.join(ctx.homeDir, "checkouts");
  privateDirectory(checkouts);
  const worktree = path.join(checkouts, run.rootRunId);
  const revision = run.plan.sourceRevision!;
  const git = async (...args: string[]) => {
    const result = await execSilent({
      command: "git", args, cwd: worktree, env, signal, killProcessGroup: true, timeoutSec: 60, mode: "node-hidden",
    });
    if (result.exitCode !== 0) throw new Error("Unable to prepare the pinned source");
    return result.stdout.trim();
  };
  if (!fs.existsSync(worktree)) {
    privateDirectory(worktree);
    await git("init", "--quiet", "--template=");
    const base = ctx.project.target.baseBranch;
    const ref = base?.startsWith("origin/") ? revision + ":refs/remotes/" + base : revision;
    await git("fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--depth=1", "--", fs.realpathSync(ctx.repo), ref);
    await git("checkout", "--quiet", "--detach", revision);
    fs.writeFileSync(path.join(worktree, ".git", "sf-owner"), owner(run), { flag: "wx", mode: 0o600 });
  }
  return worktree;
}

export async function verifyLeaf(ctx: FlowContext, run: FlowRun, node: FlowNode, signal: AbortSignal): Promise<FlowResult> {
  const root = path.join(ctx.factory.runsDir, ".compositions", run.rootRunId);
  const home = path.join(root, "home");
  const check = selectFlowCheck(ctx.registered, node);
  const attempt = run.nodes.find(n => n.nodePath === node.nodePath)!.attempts.at(-1)!;
  const specId = run.plan.request.specId;
  if ("type" in check && (check.type !== "command" || !specId)) {
    return unavailable("VERIFIER_ENVIRONMENT", "Bind a work order and a supported local holdout verifier.", "waiting_input");
  }
  const sourceChanged = () => unavailable("CANDIDATE_CHANGED", "Inspect the isolated checkout and preview a fresh baseline.");
  try {
    privateDirectory(home);
    const env = checkEnvironment(ctx.repo, home);
    const worktree = await checkout(ctx, run, env, signal);
    if (!workspaceCurrent(ctx.homeDir, run)) return sourceChanged();
    const holdoutDir = path.join(ctx.factory.rootDir, "holdout", specId ?? run.rootRunId);
    const task = runCheckCommand(check, {
      worktreePath: worktree, runId: run.rootRunId, specId: specId ?? run.rootRunId, holdoutDir,
      env, signal, defaultTimeoutSec: ctx.stepTimeoutSec, silentExecMode: "node-hidden",
    });
    const allowed = "type" in check ? path.join(ctx.factory.rootDir, "holdout") : worktree;
    if (!inside(allowed, task.cwd) || !inside(fs.realpathSync(allowed), fs.realpathSync(task.cwd))) {
      return unavailable("SCOPE_VIOLATION", "Check the registered command working directory.");
    }
    const result = await task.execute();
    const { exitCode, timedOut, durationMs, processExited } = result;
    const receipt = {
      rootRunId: run.rootRunId, nodePath: node.nodePath, attempt: attempt.attempt, inputDigest: attempt.inputDigest,
      exitCode, timedOut, durationMs, processExited, outputDigest: flowDigest([result.stdout, result.stderr]),
    };
    const evidenceRef = "check-" + flowDigest(receipt);
    const evidenceDir = path.join(root, "evidence");
    privateDirectory(evidenceDir);
    fs.writeFileSync(path.join(evidenceDir, evidenceRef + ".json"), JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
    if (timedOut || exitCode !== 0) {
      const failed = timedOut
        ? unavailable("TOOL_TIMEOUT", "Check the time limit and tool capacity before retrying.")
        : unavailable("ASSERTION_FAILED", "Inspect the failing check before retrying.");
      return { ...failed, evidenceRef, exitCode, processExited };
    }
    if (!workspaceCurrent(ctx.homeDir, run)) return { ...sourceChanged(), evidenceRef, exitCode, processExited };
    return { status: "succeeded", evidenceRef, exitCode, processExited };
  } catch {
    if (signal.aborted) return unavailable("EXECUTION_STOPPED", "Check the lease or cancellation request.");
    return unavailable("WORKSPACE_UNAVAILABLE", "Check the pinned Git source, check directory and local toolchain.");
  }
}
