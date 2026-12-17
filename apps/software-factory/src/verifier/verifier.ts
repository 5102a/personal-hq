import { inside } from "../onboarding/trial.js";
import { sanitizeOutput, saveCheckLog, saveRound } from "./evidence.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { digest } from "../state/actions.js";
import type { TraceInput, TraceStatus } from "../trace/model.js";
import { appendTrace } from "../trace/store.js";
import { readOnlyCommand } from "../exec/read-only.js";
import { execShellSilent, execSilent, type SilentExecResult } from "../exec/silent-exec.js";
import type { CheckResult, DeterministicCheck, HoldoutCheck, SilentExecMode, WorkOrder } from "../types.js";
import { getChangedFiles } from "../workspace/git-worktree.js";
import { evaluateScope } from "../workspace/scope.js";

interface VerifyTrace {
  onActivity?: () => void;
  runDir: string;
  parentSpanId: string;
  nodeId: string;
  attempt: number;
  links?: string[];
}

// Only ordinal check identities, version digests and fixed outcome codes cross this boundary.
// Neither the check names nor the rendered commands, diagnostics or holdout paths belong here.
function verificationTrace(opts: VerifyOptions) {
  const trace = opts.trace;
  const traceLinks: string[] = [];
  const prerequisites = new Map<string, string>();
  let current: { spanId: string; started: number } | undefined;
  const emit = (event: TraceInput) => {
    if (!trace) return;
    appendTrace(trace.runDir, {
      source: "verifier", sourceEventId: event.spanId + ":" + event.status,
      parentSpanId: trace.parentSpanId, stage: "verify", nodeId: trace.nodeId, attempt: trace.attempt, ...event,
    });
  };

  function start(layer: CheckResult["layer"], index: number, check?: { name: string; requires?: string[]; inputs?: string[] }) {
    if (!trace) return;
    const spanId = `check:${layer}:${trace.attempt}:${index}`;
    const links = layer === "scope" ? trace.links ?? [] : [traceLinks[0]!];
    for (const name of check?.requires ?? []) {
      const id = prerequisites.get(name);
      if (id) links.push(id);
    }
    if (layer === "deterministic" && check) prerequisites.set(check.name, spanId);
    traceLinks.push(spanId);
    current = { spanId, started: Date.now() };
    const inputDigest = check?.inputs?.length
      ? digest(check.inputs.map(id => [id, opts.inputVersions[id]])) : undefined;
    emit({ type: "check.started", kind: "check", spanId, links, status: "running", inputDigest });
  }

  function finish(status: TraceStatus, reason?: string, result?: CheckResult) {
    if (!current) return;
    const { spanId, started } = current;
    const durationMs = status === "blocked" ? 0 : Math.max(0, Date.now() - started);
    const outputDigest = result && digest(result);
    emit({ type: "check." + status, kind: "check", spanId, status, reason, durationMs,
      outputDigest, evidenceRefs: outputDigest ? ["check:" + outputDigest, ...(result?.logDigest ? ["log:" + result.logDigest] : [])] : undefined });
    current = undefined;
  }

  function commandResult(result: SilentExecResult | string[]) {
    return Array.isArray(result) ? undefined : result;
  }

  async function tool<T extends SilentExecResult | string[]>(tool: string, call: () => Promise<T>): Promise<T> {
    if (!current) return call();
    const parentSpanId = current.spanId;
    const spanId = "tool:" + parentSpanId;
    const common = { kind: "tool", spanId, parentSpanId, tool } as const;
    emit({ ...common, type: "tool.started", status: "running" });
    const started = Date.now();
    try {
      const result = await call();
      const command = commandResult(result);
      const status = command && (command.timedOut || command.exitCode !== 0) ? "failed" : "passed";
      const durationMs = command?.durationMs ?? Math.max(0, Date.now() - started);
      const reason = command?.stoppedBy ?? (command?.timedOut ? "timeout" : command?.error ? "execution_error"
        : status === "failed" ? "nonzero_exit" : undefined);
      emit({ ...common, type: "tool." + status, status, durationMs, reason,
        peakProcesses: command?.peakProcesses, processExited: command?.processExited });
      return result;
    } catch (error) {
      emit({ ...common, type: "tool.failed", status: "failed", reason: "execution_error",
        durationMs: Math.max(0, Date.now() - started) });
      throw error;
    }
  }
  return { start, finish, tool, traceLinks };
}

export interface VerifyOptions {
  signal?: AbortSignal;
  trace?: VerifyTrace;
  revision?: { changeDigest: string; changedFiles: string[]; scratch: string };
  captureChange?: (files: string[]) => Promise<string>;
  onEvidence?: (ref: string) => void;
  spec: WorkOrder;
  runId: string;
  worktreePath: string;
  holdoutBaseDir: string;
  logsDir: string;
  defaultTimeoutSec: number;
  silentExecMode: SilentExecMode;
  pythonwPath?: string;
  inputVersions: Record<string, string>;
  resourceId?: string;
  checkExecution: () => void;
  roleWriteDirs?: string[];
  roleDenyDirs?: string[];
}

export interface VerificationSummary {
  changeDigest?: string;
  traceLinks?: string[];
  allPassed: boolean;
  scopePassed: boolean;
  changedFiles: string[];
  scopeViolations: string[];
  checks: CheckResult[];
  failureFingerprint: string | null;
  redactedFeedbackForBuilder: string;
}

function redactHoldoutOutput(raw: string, holdoutDir: string): string {
  const normalizedHoldout = holdoutDir.replace(/\\/g, "/");
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .filter((line) => !line.replace(/\\/g, "/").includes(normalizedHoldout))
    .filter((line) => !/^\s*at\s+/.test(line));

  const snippet = lines.slice(0, 6).join(" | ");
  if (!snippet) {
    return "Holdout scenario assertion failed (details redacted to preserve holdout isolation).";
  }
  return snippet.slice(0, 400);
}

function summarizeDeterministicOutput(stdout: string, stderr: string, timedOut: boolean): string {
  if (timedOut) return "Check timed out (watchdog terminated process tree).";
  const lines = sanitizeOutput(stderr + "\n" + stdout).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const first = lines.findIndex(l => /^(?:FAIL(?:ED)?\b|not ok\b|[×✗✖❯])|\b(?:AssertionError|TypeError|ReferenceError|SyntaxError|error TS\d+)\b/i.test(l));
  const summary = lines.find(l => /\b\d+ (?:failed|failures)\b|^# fail \d+/i.test(l));
  const excerpt = first >= 0 ? lines.slice(first, first + 4) : lines.slice(-8);
  if (summary && !excerpt.includes(summary)) excerpt.unshift(summary);
  return excerpt.join(" | ").slice(0, 600) || "Command failed with non-zero exit code.";
}

export async function hasVerifierCapabilities(
  spec: WorkOrder,
  cwd: string,
  runtime: Pick<VerifyOptions, "silentExecMode" | "pythonwPath">,
  trace?: Omit<VerifyTrace, "attempt"> & { attempt?: number }
): Promise<boolean> {
  if (!spec.gates.holdout?.some((check) => check.type === "aap-recipe")) return true;
  const spanId = "tool:verifier:" + randomUUID();
  const started = Date.now();
  const emit = (status: TraceStatus, reason?: string) => {
    if (trace) appendTrace(trace.runDir, {
      source: "verifier", sourceEventId: spanId + ":" + status, type: "tool." + status, kind: "tool",
      spanId, parentSpanId: trace.parentSpanId, nodeId: trace.nodeId, attempt: trace.attempt,
      tool: "verifier-capability", status, reason,
      durationMs: status === "running" ? undefined : Math.max(0, Date.now() - started),
    });
  };
  emit("running");
  try {
    const help = await execSilent({
      command: "aap",
      args: ["recipe", "--help"],
      cwd: fs.existsSync(cwd) ? cwd : path.dirname(cwd),
      timeoutSec: 10,
      mode: runtime.silentExecMode,
      pythonwPath: runtime.pythonwPath,
    });
    const advertised = /^\s*(?:(?:Usage:\s*)?aap\s+recipe\s+)?run(?:\s|$)/m;
    const available = help.exitCode === 0 && !help.timedOut && advertised.test(help.stdout);
    emit(available ? "passed" : "blocked", available ? undefined : help.timedOut ? "timeout" : "verifier_environment");
    return available;
  } catch (error) {
    emit("failed", "execution_error");
    throw error;
  }
}

export function runCheckCommand(
  check: DeterministicCheck | HoldoutCheck,
  options: Pick<VerifyOptions, "worktreePath" | "runId" | "defaultTimeoutSec" | "silentExecMode" | "pythonwPath"> & {
    specId: string;
    holdoutDir: string;
    env?: Record<string, string | undefined>;
    signal?: AbortSignal;
  },
) {
  const { worktreePath, holdoutDir, specId, runId, env, signal } = options;
  const timeoutSec = check.timeoutSec ?? options.defaultTimeoutSec;
  const common = {
    timeoutSec, env, signal, killProcessGroup: true, mode: options.silentExecMode, pythonwPath: options.pythonwPath,
  };
  if (!("type" in check)) {
    const cwd = path.resolve(worktreePath, check.cwd ?? ".");
    return { cwd, label: check.command, tool: "shell", execute: () => execShellSilent(check.command, { ...common, cwd }) };
  }
  if (check.type === "aap-recipe") {
    const args = ["recipe", "run", check.recipeId!, ...(check.profile ? ["--profile", check.profile] : []), "--json"];
    const base = path.dirname(holdoutDir);
    const cwd = fs.existsSync(base) ? base : path.dirname(base);
    return { cwd, label: "aap " + args.join(" "), tool: "aap-recipe",
      execute: () => execSilent({ ...common, command: "aap", args, cwd }) };
  }
  const cwd = fs.existsSync(holdoutDir) ? holdoutDir : path.dirname(holdoutDir);
  const label = (check.command ?? "").replaceAll("{{worktree}}", () => worktreePath)
    .replaceAll("{{holdoutDir}}", () => holdoutDir)
    .replaceAll("{{specId}}", () => specId)
    .replaceAll("{{runId}}", () => runId);
  return { cwd, label, tool: "shell", execute: () => execShellSilent(label, { ...common, cwd }) };
}

export async function runVerificationSuite(opts: VerifyOptions): Promise<VerificationSummary> {
  const trace = verificationTrace(opts);
  const checks: CheckResult[] = [];
  let complete = false;
  let changeDigest = opts.revision?.changeDigest;
  try {
    const result = await verify(opts, trace, checks, async files => {
      if (opts.captureChange) changeDigest = await opts.captureChange(files);
    });
    complete = true;
    result.changeDigest = changeDigest;
    if (opts.trace) result.traceLinks = trace.traceLinks;
    return result;
  } catch (error) {
    const cancelled = error instanceof Error && error.name === "AbortError";
    trace.finish(cancelled ? "cancelled" : "failed", cancelled ? "cancelled" : "verification_error");
    throw error;
  } finally {
    const ref = saveRound(opts.trace?.runDir ?? path.dirname(opts.logsDir), opts.runId,
      opts.trace?.attempt ?? 1, checks, complete, changeDigest);
    opts.onEvidence?.(ref);
  }
}

async function verify(opts: VerifyOptions, trace: ReturnType<typeof verificationTrace>, checks: CheckResult[],
    capture: (files: string[]) => Promise<void>): Promise<VerificationSummary> {
  function seal(layer: "holdout" | "deterministic", index: number, name: string, res: SilentExecResult) {
    const evidence = saveCheckLog(opts.logsDir, opts.trace?.attempt ?? 1, index + 1, layer, res);
    if (opts.signal?.aborted || res.stoppedBy) {
      checks.push({ layer, name, passed: false, exitCode: res.exitCode, timedOut: res.timedOut, durationMs: res.durationMs,
        sanitizedSymptom: "Verification interrupted", interrupted: true, ...evidence });
      opts.signal?.throwIfAborted();
      throw new Error("Verification process stopped: " + res.stoppedBy);
    }
    return evidence;
  }
  function record(check: CheckResult) {
    checks.push(check);
    const status = check.passed ? "passed" : check.blockedBy?.length ? "blocked" : "failed";
    const reason = check.passed ? undefined : check.layer === "scope" ? "scope_violation"
      : check.blockedBy?.length ? "prerequisite_failed" : check.timedOut ? "timeout" : "check_failed";
    trace.finish(status, reason, check);
  }
  const env = opts.resourceId ? { SF_RESOURCE_ID: opts.resourceId } : undefined;
  const gitCtx = { silentExecMode: opts.silentExecMode, pythonwPath: opts.pythonwPath };

  // Layer 1: Deterministic Scope Boundary Check (WorkOrder scope ∩ Role directory policy)
  trace.start("scope", 1);
  const changedFiles = opts.revision?.changedFiles ?? await trace.tool("git-status", () => getChangedFiles(opts.worktreePath, gitCtx));
  const scopeEval = evaluateScope(
    changedFiles,
    opts.spec.scope.allowedPaths,
    opts.spec.scope.forbiddenPaths ?? [],
    opts.roleWriteDirs ?? [],
    opts.roleDenyDirs ?? []
  );
  const scopeViolations = scopeEval.violations.map((v) => `${v.path} (${v.reason})`);

  record({
    layer: "scope",
    name: "scope-boundary",
    passed: scopeEval.ok,
    exitCode: scopeEval.ok ? 0 : 1,
    durationMs: 0,
    timedOut: false,
    sanitizedSymptom: scopeEval.ok
      ? `All ${changedFiles.length} changed file(s) are inside allowedPaths.`
      : `Scope violation: ${scopeViolations.join("; ")}`,
  });

  if (!scopeEval.ok) {
    return {
      allPassed: false,
      scopePassed: false,
      changedFiles,
      scopeViolations,
      checks,
      failureFingerprint: `scope:${scopeViolations.join(",")}`,
      redactedFeedbackForBuilder: `Scope violation detected. Revert out-of-scope files: ${scopeViolations.join("; ")}`,
    };
  }

  await capture(changedFiles);
  let nextHeartbeat = 0;
  // Only signal real output, without exposing verification or holdout text.
  const activity = () => {
    const now = Date.now();
    if (now < nextHeartbeat) return;
    nextHeartbeat = now + 500;
    opts.trace?.onActivity?.();
  };
  const output = { onStdout: activity, onStderr: activity };
  const command = (line: string, cwd: string, timeoutSec: number, root: string) => {
    const args = { ...output, cwd, env, signal: opts.signal, timeoutSec, mode: opts.silentExecMode, pythonwPath: opts.pythonwPath };
    if (!opts.revision) return execShellSilent(line, args);
    if (!inside(root, cwd) || !inside(fs.realpathSync(root), fs.realpathSync(cwd))) {
      throw new Error("Check directory is outside the verification root");
    }
    return execSilent(readOnlyCommand({ ...args, command: line, shell: true }, opts.revision.scratch));
  };

  // Layer 2: Deterministic Repo Checks (lint, typecheck, build, unit tests)
  const passedNames = new Set<string>();
  for (const [index, det] of (opts.spec.gates.deterministic ?? []).entries()) {
    trace.start("deterministic", index + 1, det);
    opts.checkExecution();
    const blockedBy = det.requires?.filter(name => !passedNames.has(name));
    if (blockedBy?.length) {
      record({
        layer: "deterministic", name: det.name, passed: false, blockedBy,
        exitCode: -1, durationMs: 0, timedOut: false, sanitizedSymptom: "Not run. Blocked by " + blockedBy.join(", "),
      });
      continue;
    }
    const checkCwd = det.cwd ? path.resolve(opts.worktreePath, det.cwd) : opts.worktreePath;
    const res = await trace.tool("shell", () =>
      command(det.command, checkCwd, det.timeoutSec ?? opts.defaultTimeoutSec, opts.worktreePath));
    const evidence = seal("deterministic", index, det.name, res);
    const passed = !res.timedOut && res.exitCode === 0;
    if (passed) passedNames.add(det.name);
    record({
      layer: "deterministic",
      name: det.name,
      ...(det.inputs ? { inputVersions: Object.fromEntries(det.inputs.map(id => [id, opts.inputVersions[id]!])) } : {}),
      passed,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      timedOut: res.timedOut,
      sanitizedSymptom: passed
        ? "PASS"
        : summarizeDeterministicOutput(res.stdout, res.stderr, res.timedOut),
      ...evidence,
    });
  }

  // Layer 3: Isolated Holdout Checks (executed outside builder visibility)
  const holdoutDir = path.join(opts.holdoutBaseDir, opts.spec.metadata.id);
  for (const [index, h] of (opts.spec.gates.holdout ?? []).entries()) {
    trace.start("holdout", index + 1, h);
    opts.checkExecution();
    let res;
    if (h.type === "aap-recipe") {
      if (opts.revision) throw new Error("Read-only isolation unavailable for AAP recipes");
      const args = ["recipe", "run", h.recipeId!];
      if (h.profile) {
        args.push("--profile", h.profile);
      }
      args.push("--json");
      res = await trace.tool("aap-recipe", () => execSilent({
        ...output, command: "aap", killProcessGroup: true,
        args,
        cwd: fs.existsSync(opts.holdoutBaseDir) ? opts.holdoutBaseDir : path.dirname(opts.holdoutBaseDir),
        env,
        signal: opts.signal,
        timeoutSec: h.timeoutSec ?? opts.defaultTimeoutSec,
        mode: opts.silentExecMode,
        pythonwPath: opts.pythonwPath,
      }));
    } else {
      const renderedCmd = (h.command ?? "")
        .replace(/\{\{worktree\}\}/g, opts.worktreePath)
        .replace(/\{\{holdoutDir\}\}/g, holdoutDir)
        .replace(/\{\{specId\}\}/g, opts.spec.metadata.id)
        .replace(/\{\{runId\}\}/g, opts.runId);
      const cwd = fs.existsSync(holdoutDir) ? holdoutDir : opts.holdoutBaseDir;
      res = await trace.tool("shell", () => command(renderedCmd, cwd, h.timeoutSec ?? opts.defaultTimeoutSec, opts.holdoutBaseDir));
    }

    const evidence = seal("holdout", index, h.name, res);
    if (h.type === "aap-recipe" && (res.exitCode === 127 || res.error ||
        (res.exitCode !== 0 && /unknown (?:command|subcommand)|unsupported subcommand/i.test(res.stderr)))) {
      const check: CheckResult = { layer: "holdout", name: h.name, passed: false, durationMs: res.durationMs,
        timedOut: res.timedOut, exitCode: res.exitCode, sanitizedSymptom: "Verifier environment unavailable", ...evidence };
      checks.push(check);
      trace.finish("failed", "verifier_environment", check);
      throw new Error("Verifier environment lost AAP recipe support. Check the adapter before starting a new run.");
    }
    const passed = !res.timedOut && res.exitCode === 0;
    const redact = h.redactOutputOnFailure !== false;
    const symptom = passed
      ? "PASS"
      : res.timedOut
        ? `Holdout '${h.name}' timed out.`
        : redact
          ? redactHoldoutOutput(sanitizeOutput(`${res.stderr}\n${res.stdout}`), holdoutDir)
          : summarizeDeterministicOutput(res.stdout, res.stderr, res.timedOut);

    record({
      layer: "holdout",
      name: h.name,
      ...(h.inputs ? { inputVersions: Object.fromEntries(h.inputs.map(id => [id, opts.inputVersions[id]!])) } : {}),
      passed,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      timedOut: res.timedOut,
      sanitizedSymptom: symptom,
      ...evidence,
    });
  }

  const failed = checks.filter((c) => !c.passed);
  const allPassed = failed.length === 0;
  const failureFingerprint = allPassed
    ? null
    : failed.map((f) => `${f.layer}:${f.name}:${f.exitCode}:${f.sanitizedSymptom.slice(0, 80)}`).join("||");

  const redactedFeedbackForBuilder = allPassed
    ? ""
    : failed
        .map((f) => `- [${f.layer}] ${f.name} (exit=${f.exitCode}): ${f.sanitizedSymptom}`)
        .join("\n");

  return {
    allPassed,
    scopePassed: true,
    changedFiles,
    scopeViolations: [],
    checks,
    failureFingerprint,
    redactedFeedbackForBuilder,
  };
}
