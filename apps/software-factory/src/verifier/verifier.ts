import fs from "node:fs";
import path from "node:path";
import { execShellSilent, execSilent } from "../exec/silent-exec.js";
import type { CheckResult, SilentExecMode, WorkOrder } from "../types.js";
import { getChangedFiles } from "../workspace/git-worktree.js";
import { evaluateScope } from "../workspace/scope.js";

export interface VerifyOptions {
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
  allPassed: boolean;
  scopePassed: boolean;
  changedFiles: string[];
  scopeViolations: string[];
  checks: CheckResult[];
  failureFingerprint: string | null;
  redactedFeedbackForBuilder: string;
}

function sanitizeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9-_]+/g, "_");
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
  const combined = `${stderr}\n${stdout}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return combined.slice(-8).join(" | ").slice(0, 600) || "Command failed with non-zero exit code.";
}

export async function hasVerifierCapabilities(
  spec: WorkOrder,
  cwd: string,
  runtime: Pick<VerifyOptions, "silentExecMode" | "pythonwPath">
): Promise<boolean> {
  if (!spec.gates.holdout?.some((check) => check.type === "aap-recipe")) return true;
  const help = await execSilent({
    command: "aap",
    args: ["recipe", "--help"],
    cwd: fs.existsSync(cwd) ? cwd : path.dirname(cwd),
    timeoutSec: 10,
    mode: runtime.silentExecMode,
    pythonwPath: runtime.pythonwPath,
  });
  const advertised = /^\s*(?:(?:Usage:\s*)?aap\s+recipe\s+)?run(?:\s|$)/m;
  return help.exitCode === 0 && !help.timedOut && advertised.test(help.stdout);
}

export async function runVerificationSuite(opts: VerifyOptions): Promise<VerificationSummary> {
  const checks: CheckResult[] = [];
  const env = opts.resourceId ? { SF_RESOURCE_ID: opts.resourceId } : undefined;
  const gitCtx = { silentExecMode: opts.silentExecMode, pythonwPath: opts.pythonwPath };

  // Layer 1: Deterministic Scope Boundary Check (WorkOrder scope ∩ Role directory policy)
  const changedFiles = await getChangedFiles(opts.worktreePath, gitCtx);
  const scopeEval = evaluateScope(
    changedFiles,
    opts.spec.scope.allowedPaths,
    opts.spec.scope.forbiddenPaths ?? [],
    opts.roleWriteDirs ?? [],
    opts.roleDenyDirs ?? []
  );
  const scopeViolations = scopeEval.violations.map((v) => `${v.path} (${v.reason})`);

  checks.push({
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

  // Layer 2: Deterministic Repo Checks (lint, typecheck, build, unit tests)
  const passedNames = new Set<string>();
  for (const det of opts.spec.gates.deterministic ?? []) {
    opts.checkExecution();
    const blockedBy = det.requires?.filter(name => !passedNames.has(name));
    if (blockedBy?.length) {
      checks.push({
        layer: "deterministic", name: det.name, passed: false, blockedBy,
        exitCode: -1, durationMs: 0, timedOut: false, sanitizedSymptom: "Not run. Blocked by " + blockedBy.join(", "),
      });
      continue;
    }
    const checkCwd = det.cwd ? path.resolve(opts.worktreePath, det.cwd) : opts.worktreePath;
    const res = await execShellSilent(det.command, {
      cwd: checkCwd,
      env,
      timeoutSec: det.timeoutSec ?? opts.defaultTimeoutSec,
      mode: opts.silentExecMode,
      pythonwPath: opts.pythonwPath,
    });
    const logPath = path.join(opts.logsDir, `det-${sanitizeFilename(det.name)}.log`);
    fs.writeFileSync(
      logPath,
      `command: ${det.command}\ncwd: ${checkCwd}\nexitCode: ${res.exitCode}\ntimedOut: ${res.timedOut}\n--- STDOUT ---\n${res.stdout}\n--- STDERR ---\n${res.stderr}`,
      "utf8"
    );

    const passed = !res.timedOut && res.exitCode === 0;
    if (passed) passedNames.add(det.name);
    checks.push({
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
      logPath,
    });
  }

  // Layer 3: Isolated Holdout Checks (executed outside builder visibility)
  const holdoutDir = path.join(opts.holdoutBaseDir, opts.spec.metadata.id);
  for (const h of opts.spec.gates.holdout ?? []) {
    opts.checkExecution();
    let res;
    let executedLabel = "";
    if (h.type === "aap-recipe") {
      const args = ["recipe", "run", h.recipeId!];
      if (h.profile) {
        args.push("--profile", h.profile);
      }
      args.push("--json");
      executedLabel = `aap ${args.join(" ")}`;
      res = await execSilent({
        command: "aap",
        args,
        cwd: fs.existsSync(opts.holdoutBaseDir) ? opts.holdoutBaseDir : path.dirname(opts.holdoutBaseDir),
        env,
        timeoutSec: h.timeoutSec ?? opts.defaultTimeoutSec,
        mode: opts.silentExecMode,
        pythonwPath: opts.pythonwPath,
      });
      if (res.exitCode === 127 || res.error || (res.exitCode !== 0 && /unknown (?:command|subcommand)|unsupported subcommand/i.test(res.stderr))) {
        throw new Error("Verifier environment lost AAP recipe support. Check the adapter before starting a new run.");
      }
    } else {
      const renderedCmd = (h.command ?? "")
        .replace(/\{\{worktree\}\}/g, opts.worktreePath)
        .replace(/\{\{holdoutDir\}\}/g, holdoutDir)
        .replace(/\{\{specId\}\}/g, opts.spec.metadata.id)
        .replace(/\{\{runId\}\}/g, opts.runId);
      executedLabel = renderedCmd;
      res = await execShellSilent(renderedCmd, {
        cwd: fs.existsSync(holdoutDir) ? holdoutDir : opts.holdoutBaseDir,
        env,
        timeoutSec: h.timeoutSec ?? opts.defaultTimeoutSec,
        mode: opts.silentExecMode,
        pythonwPath: opts.pythonwPath,
      });
    }

    const logPath = path.join(opts.logsDir, `holdout-${sanitizeFilename(h.name)}.log`);
    fs.writeFileSync(
      logPath,
      `holdout: ${h.name}\ntype: ${h.type}\ncommand: ${executedLabel}\nexitCode: ${res.exitCode}\ntimedOut: ${res.timedOut}\n--- STDOUT ---\n${res.stdout}\n--- STDERR ---\n${res.stderr}`,
      "utf8"
    );

    const passed = !res.timedOut && res.exitCode === 0;
    const redact = h.redactOutputOnFailure !== false;
    const symptom = passed
      ? "PASS"
      : res.timedOut
        ? `Holdout '${h.name}' timed out.`
        : redact
          ? redactHoldoutOutput(`${res.stderr}\n${res.stdout}`, holdoutDir)
          : summarizeDeterministicOutput(res.stdout, res.stderr, res.timedOut);

    checks.push({
      layer: "holdout",
      name: h.name,
      ...(h.inputs ? { inputVersions: Object.fromEntries(h.inputs.map(id => [id, opts.inputVersions[id]!])) } : {}),
      passed,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      timedOut: res.timedOut,
      sanitizedSymptom: symptom,
      logPath,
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
