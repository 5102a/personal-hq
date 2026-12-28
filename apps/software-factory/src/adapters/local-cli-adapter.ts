import { roleLogPath, writeRoleLog } from "./logs.js";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  AgyHeadlessPermissionError,
  detectAgyHeadlessDenial,
  unwrapAgyEnvelopeText,
} from "./agy-contract.js";
import { parseReviewDecision, parseReviewObject } from "./review.js";
import { oneShotHarness } from "./harness.js";
import { claudeSessionHarness, readClaudeTurn, type ClaudeTurn, type RestoredClaudeTurn } from "./claude-session.js";
import { tracedExec, tracedPatch } from "./trace.js";
import { evaluateScope, matchesAnyGlob } from "../workspace/scope.js";
import { agencyRoles, agentOsInvocation } from "./agentos.js";
import { buildDeveloperInstructions, type CompiledCliInvocation, compileRoleForLocalCli, type CompiledStage } from "../profiles/compiler.js";
import type {
  BuildOutcome,
  ExecutionPlan,
  ExecutionTargetConfig,
  FileOperation,
  LocalCliProviderConfig,
  ResolvedRoleContext,
  ReviewOutcome,
} from "../types.js";
import {
  buildBuildPrompt,
  buildGoalPrompt,
  buildPlanPrompt,
  buildReviewPrompt,
  extractJsonObject,
} from "./prompts.js";
import type {
  AdapterRuntimeContext,
  AgentAdapter,
  HarnessAdapter,
  BuildRequest,
  PlanRequest,
  ReviewRequest,
} from "./types.js";

function validatePatchPath(root: string, file: string, targets: ReadonlySet<string>): void {
  if (file.startsWith("..")) throw new Error("Unsafe Codex patch path");
  let current = root;
  const parts = file.split("/");
  for (const [i, part] of parts.entries()) {
    // Require canonical paths even on case-insensitive hosts (no ADS or device names).
    if (!part.trim() || /[\\:<>|"?*\x00-\x1f]|[. ]$/.test(part) ||
        /^(?:\.git|git~1)$/i.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) ||
        (process.platform === "win32" && /~\d/.test(part))) {
      throw new Error("Unsafe Codex patch path");
    }
    if (i < parts.length - 1 && targets.has(parts.slice(0, i + 1).join("/").toLowerCase())) {
      throw new Error("Conflicting file and directory in Codex patch");
    }
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) continue;
    const validType = i < parts.length - 1 ? stat.isDirectory() : stat.isFile() && stat.nlink === 1;
    if (stat.isSymbolicLink() || !validType) {
      throw new Error("Unsafe Codex patch target");
    }
  }
}

const waitingInputs = /^SF_WAITING_INPUTS(?:\r?\n|$)/;

function applyCodexPatch(req: BuildRequest, text: string): Pick<BuildOutcome, "summary" | "operationsApplied" | "needsInput"> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Invalid Codex patch JSON");
  }
  if (!parsed || typeof parsed !== "object" || Object.keys(parsed).length !== 2 ||
      !("summary" in parsed) || typeof parsed.summary !== "string" || !parsed.summary.trim() ||
      !("operations" in parsed) || !Array.isArray(parsed.operations)) {
    throw new Error("Invalid or empty Codex patch");
  }

  if (waitingInputs.test(parsed.summary.trim())) {
    if (parsed.operations.length) throw new Error("Waiting Codex patch cannot include writes");
    return { summary: parsed.summary, needsInput: true, operationsApplied: [] };
  }
  if (!parsed.operations.length) throw new Error("Empty Codex patch");

  // Preflight the whole batch before handing it to the sequential patch applier.
  const files = new Set<string>();
  const operations: FileOperation[] = [];
  for (const op of parsed.operations) {
    if (op?.action !== "write" || typeof op.path !== "string" || typeof op.content !== "string" ||
        Object.keys(op).length !== 3) {
      throw new Error("Invalid Codex patch write");
    }
    const key = op.path.toLowerCase();
    if (files.has(key)) throw new Error("Duplicate Codex patch target");
    files.add(key);
    operations.push({ action: "write", path: op.path, content: op.content });
  }
  const { allowedPaths, forbiddenPaths = [] } = req.specView.scope;
  const cap = req.role?.capabilities;
  const paths = operations.map(op => op.path);
  const check = evaluateScope(paths, allowedPaths, forbiddenPaths, cap?.writeDirs, cap?.denyDirs);
  const denied = [...forbiddenPaths, ...(cap?.denyDirs ?? [])].map(pattern => pattern.toLowerCase());
  if (!check.ok || [...files].some(file => matchesAnyGlob(file, denied))) {
    throw new Error("Codex patch scope violation");
  }
  for (const file of paths) validatePatchPath(req.runtime.worktreePath, file, files);
  const operationsApplied = tracedPatch(req, {
    worktreePath: req.runtime.worktreePath, operations, allowedPaths, forbiddenPaths, enforceScopePreWrite: true,
  });
  return { summary: parsed.summary, operationsApplied };
}

function fallbackRoleContext(roleName: string): ResolvedRoleContext {
  return {
    roleName,
    capabilities: {
      toolsAllow: [],
      toolsDeny: [],
      mcpAllow: [],
      mcpDeny: [],
      skills: [],
      readDirs: [],
      writeDirs: [],
      denyDirs: [],
    },
  };
}

/**
 * Unwraps envelope formats produced by CLI `--output-format json` (e.g. agy/claude)
 * when the inner payload is stored under `result`, `response`, or `text`.
 *
 * Kept as an exported alias so callers/tests can exercise the exact envelope policy;
 * the agy 1.5.32 headless auto-deny contract lives in {@link unwrapAgyEnvelopeText}.
 */
export function unwrapCliTextOutput(raw: string, stage: CompiledStage = "plan"): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return trimmed;
  if (stage !== "review") {
    return unwrapAgyEnvelopeText(raw);
  }
  const parsed = parseReviewObject(trimmed);
  const denial = detectAgyHeadlessDenial(parsed);
  if (denial && (denial.deniedActions.length > 0 || denial.permissionDenials.length > 0)) {
    throw new AgyHeadlessPermissionError(denial);
  }
  if (denial?.isError) {
    throw new Error("Read-only CLI contract failed (permission denied or provider rejected)");
  }
  const fields = [parsed.result, parsed.response, parsed.text].filter(
    (field): field is string => typeof field === "string" && !!field.trim());
  if (Object.hasOwn(parsed, "approved") ||
      Object.hasOwn(parsed, "structured_output") || fields.length > 1) return trimmed;
  return fields[0] ?? trimmed;
}

export { AgyHeadlessPermissionError };

/**
 * First-class local CLI adapter supporting `agy`, `codex`, `claude`, and `custom` presets.
 * Compiles canonical RoleProfiles into native CLI flags and invokes them directly on the
 * local machine with zero-popup Windows execution and stdin prompt passing.
 */
export class LocalCliAdapter implements AgentAdapter {
  constructor(
    public readonly providerId: string,
    private readonly config: LocalCliProviderConfig,
    restored?: RestoredClaudeTurn
  ) {
    if (config.claudeNativeSession && (config.preset !== "claude" || config.extraArgs?.length)) {
      throw new Error("Native Claude sessions require the Claude preset without extraArgs");
    }
    this.harness = config.claudeNativeSession
      ? claudeSessionHarness((req, turn) => this.runBuild(req, buildGoalPrompt, turn), restored)
      : oneShotHarness(req => this.runBuild(req, buildGoalPrompt));
  }

  readonly harness: HarnessAdapter;

  private async invoke(
    stage: CompiledStage,
    prompt: string,
    role: ResolvedRoleContext,
    runtime: AdapterRuntimeContext,
    logName: string,
    execution?: ExecutionTargetConfig,
    turn?: ClaudeTurn
  ): Promise<{ text: string; durationMs: number; logFile: string; mappings: string[] }> {
    const artifactsDir = path.join(runtime.readOnlyScratch ?? runtime.runDir, "compiled-profiles");
    const managed = this.config.agentOs;
    if (managed && (managed.role !== agencyRoles[stage] || turn || this.config.preset !== "codex" ||
        this.config.codexBuildMode !== "patch" || execution?.model || execution?.reasoningEffort)) {
      throw new Error("incompatible_agentos_role");
    }
    const callSpec = managed ? agentOsInvocation(managed, runtime.runId, logName, runtime.worktreePath,
      { operation: "prompt", prompt: buildDeveloperInstructions(role) + "\n\n" + prompt }) : undefined;
    const compiled: CompiledCliInvocation = callSpec ? {
      target: "custom", command: callSpec.command, args: callSpec.args, stdinPrompt: true,
      generatedArtifacts: [], appliedMappings: ["agentos:v1", "request:" + callSpec.request],
    } : compileRoleForLocalCli({
      provider: this.config,
      role,
      stage,
      worktreePath: runtime.worktreePath,
      artifactsDir,
      execution,
    });

    // A repair or fallback must never consume another attempt's last-message file.
    if (compiled.outputFilePath && fs.existsSync(compiled.outputFilePath)) {
      const next = path.join(artifactsDir, `codex-${stage}-${randomUUID()}.txt`);
      compiled.args[compiled.args.indexOf("-o") + 1] = next;
      compiled.outputFilePath = next;
    }
    const args = callSpec?.args ?? compiled.args.map((a) =>
      a.replace(/\{\{(prompt|worktree)\}\}/g, (_, key) => key === "prompt" ? prompt : runtime.worktreePath)
    );
    if (turn) args.push("--output-format", "json", turn.resume ? "--resume" : "--session-id", turn.id);
    const stdin = callSpec?.stdin ?? (compiled.stdinPrompt ? prompt : undefined);

    const outStage = stage === "review" ? "verify" : stage;
    let streamedAny = false;
    const { result, call } = await tracedExec({
      runtime, stage: outStage, providerId: this.providerId, role: role.roleName,
      codex: !managed && this.config.preset === "codex",
      model: this.config.preset === "custom" ? undefined : execution?.model?.trim() || this.config.model,
    }, "local-cli", prompt, {
      command: compiled.command,
      args,
      cwd: runtime.worktreePath,
      env: this.config.env,
      timeoutSec: this.config.timeoutSec ?? 300,
      stdin,
      mode: runtime.silentExecMode,
      pythonwPath: runtime.pythonwPath,
      onStdout: (chunk) => {
        if (!chunk || turn) return;
        streamedAny = true;
        runtime.onOutput?.({
          stage: outStage,
          role: role.roleName,
          providerId: this.providerId,
          ...(execution?.model ? { model: execution.model } : {}),
          ...(execution?.reasoningEffort ? { reasoningEffort: execution.reasoningEffort } : {}),
          stream: "stdout",
          text: chunk,
        });
      },
      onStderr: (chunk) => {
        if (!chunk || turn) return;
        streamedAny = true;
        runtime.onOutput?.({
          stage: outStage,
          role: role.roleName,
          providerId: this.providerId,
          ...(execution?.model ? { model: execution.model } : {}),
          ...(execution?.reasoningEffort ? { reasoningEffort: execution.reasoningEffort } : {}),
          stream: "stderr",
          text: chunk,
        });
      },
    });
    try {
      // A success envelope cannot override a non-zero process exit. Its raw JSON
      // may contain the resumable session ID, including on failure.
      if (turn && (result.stoppedBy || result.timedOut || result.exitCode !== 0)) {
        const reason = result.stoppedBy ?? (result.timedOut ? "timeout" : "exit " + result.exitCode);
        throw new Error("Native Claude invocation did not complete: " + reason);
      }
      const patch = stage === "build" && this.config.codexBuildMode === "patch";
      let extracted = turn ? readClaudeTurn(result.stdout, turn.id) : patch && !managed ? "" : result.stdout;
      if (compiled.outputFilePath && result.exitCode === 0) {
        const output = fs.lstatSync(compiled.outputFilePath, { throwIfNoEntry: false });
        if (!output?.isFile() || output.nlink !== 1 || output.size > 16 * 1024 * 1024) {
          throw new Error(patch ? "Missing or invalid Codex patch final message" : "Codex did not produce a valid last message");
        }
        extracted = fs.readFileSync(compiled.outputFilePath, "utf8").trim();
        if (!extracted) throw new Error("Codex returned an empty last message");
      }

      // Persist the raw exchange before parsing so a contract/denial failure still
      // leaves full command/stdout/stderr evidence for diagnosis.
      const logFile = roleLogPath(runtime, logName);
      writeRoleLog(
        logFile,
        [
          `preset: ${this.config.preset}`,
          `command: ${compiled.command}`,
          turn ? "args: bound native session" :
            runtime.reviewIsolation ? "args: isolated review" : `args: ${JSON.stringify(args)}`,
          `mappings: ${compiled.appliedMappings.join(", ")}`,
          `exitCode: ${result.exitCode}`,
          `timedOut: ${result.timedOut}`,
          `modeUsed: ${result.modeUsed}`,
          `durationMs: ${result.durationMs}`,
          "--- EXTRACTED ---",
          extracted,
          "--- STDOUT ---",
          turn ? "[session envelope omitted]" : result.stdout,
          "--- STDERR ---",
          turn ? "[session diagnostics omitted]" : result.stderr,
        ].join("\n")
      );

      const unwrapped = patch || turn ? extracted : unwrapCliTextOutput(extracted, stage);
      if (!streamedAny && unwrapped.trim()) {
        runtime.onOutput?.({
          stage: outStage,
          role: role.roleName,
          providerId: this.providerId,
          ...(execution?.model ? { model: execution.model } : {}),
          ...(execution?.reasoningEffort ? { reasoningEffort: execution.reasoningEffort } : {}),
          stream: "text",
          text: unwrapped,
          final: true,
        });
      }

      if (result.stoppedBy) throw new Error("CLI process stopped: " + result.stoppedBy);
      if (result.timedOut) {
        throw new Error(
          `Local CLI provider '${this.providerId}' (${this.config.preset}) timed out after ${this.config.timeoutSec ?? 300}s`
        );
      }
      if (result.exitCode !== 0) {
        const diagnostic = result.stderr || result.stdout;
        const detail = stage === "review" ? diagnostic.slice(-400) : diagnostic.slice(0, 400);
        throw new Error(`Local CLI provider '${this.providerId}' (${this.config.preset}) exited ${result.exitCode}: ${detail}`);
      }
      if (patch && !unwrapped) throw new Error("Missing or empty Codex patch final message");
      call.done(unwrapped);
      return {
        text: unwrapped,
        durationMs: result.durationMs,
        logFile,
        mappings: compiled.appliedMappings,
      };
    } catch (error) {
      throw call.processFailure(error, result);
    }
  }

  async plan(req: PlanRequest): Promise<ExecutionPlan> {
    const prompt = buildPlanPrompt(req);
    const role = req.role ?? fallbackRoleContext("planner");
    const res = await this.invoke(
      "plan",
      prompt,
      role,
      req.runtime,
      `local-cli-plan-${this.providerId}.log`,
      req.execution
    );
    const meta = {
      ...(req.execution?.model ? { model: req.execution.model } : {}),
      ...(req.execution?.reasoningEffort ? { reasoningEffort: req.execution.reasoningEffort } : {}),
    };
    try {
      const parsed = extractJsonObject<{
        summary?: string;
        steps?: string[];
        plannedFiles?: string[];
        risks?: string[];
      }>(res.text);
      return {
        summary: parsed.summary ?? "Local CLI plan completed",
        steps: Array.isArray(parsed.steps) ? parsed.steps : [],
        plannedFiles: Array.isArray(parsed.plannedFiles) ? parsed.plannedFiles : [],
        risks: Array.isArray(parsed.risks) ? parsed.risks : [],
        providerId: this.providerId,
        ...meta,
        createdAt: new Date().toISOString(),
      };
    } catch {
      return {
        summary: res.text.slice(0, 500) || "Local CLI plan completed",
        steps: ["Execute work order according to plan output"],
        plannedFiles: [],
        risks: [],
        providerId: this.providerId,
        ...meta,
        createdAt: new Date().toISOString(),
      };
    }
  }

  async build(req: BuildRequest): Promise<BuildOutcome> {
    return this.runBuild(req, buildBuildPrompt);
  }

  private async runBuild(req: BuildRequest, render: typeof buildBuildPrompt, turn?: ClaudeTurn): Promise<BuildOutcome> {
    const patch = this.config.codexBuildMode === "patch";
    const goal = turn?.resume
      ? "Continue the same task under its original scope and permissions. Fix this verification failure only:\n" + req.repairFeedback
      : render(req, patch, patch);
    const prompt = goal +
      (patch
        ? "\nIf a required input or approval is missing, put SF_WAITING_INPUTS alone on the first line of summary, explain what is missing and return an empty operations array."
        : "\nIf a required input or approval is missing, stop before editing. Return SF_WAITING_INPUTS alone on the first line, then explain the missing decision. Otherwise omit this marker.");
    const role = req.role ?? fallbackRoleContext("builder");
    const res = await this.invoke(
      "build",
      prompt,
      role,
      req.runtime,
      `local-cli-build-r${req.round}-${this.providerId}.log`,
      req.execution,
      turn
    );
    const needsInput = !patch && waitingInputs.test(res.text.trim());
    return {
      ...(needsInput ? { needsInput } : {}),
      providerId: this.providerId,
      ...(req.execution?.model ? { model: req.execution.model } : {}),
      ...(req.execution?.reasoningEffort ? { reasoningEffort: req.execution.reasoningEffort } : {}),
      ...(patch ? applyCodexPatch(req, res.text) : {
        summary: res.text.slice(0, 300) ||
          `Local CLI '${this.providerId}' (${this.config.preset}) completed round ${req.round}`,
        operationsApplied: needsInput ? [] : [`local-cli:${this.config.preset}`],
      }),
      rawLogPath: res.logFile,
      durationMs: res.durationMs,
    };
  }

  async review(req: ReviewRequest): Promise<ReviewOutcome> {
    const prompt = buildReviewPrompt(req);
    const role = req.role ?? fallbackRoleContext("reviewer");
    const res = await this.invoke(
      "review",
      prompt,
      role,
      req.runtime,
      `local-cli-review-${this.providerId}.log`,
      req.execution
    );
    return {
      providerId: this.providerId,
      ...(req.execution?.model ? { model: req.execution.model } : {}),
      ...(req.execution?.reasoningEffort ? { reasoningEffort: req.execution.reasoningEffort } : {}),
      ...parseReviewDecision(res.text),
      durationMs: res.durationMs,
    };
  }
}
