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
import { tracedExec } from "./trace.js";
import { compileRoleForLocalCli, type CompiledStage } from "../profiles/compiler.js";
import type {
  BuildOutcome,
  ExecutionPlan,
  ExecutionTargetConfig,
  LocalCliProviderConfig,
  ResolvedRoleContext,
  ReviewOutcome,
} from "../types.js";
import {
  buildBuildPrompt,
  buildPlanPrompt,
  buildReviewPrompt,
  extractJsonObject,
} from "./prompts.js";
import type {
  AdapterRuntimeContext,
  AgentAdapter,
  BuildRequest,
  PlanRequest,
  ReviewRequest,
} from "./types.js";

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
    private readonly config: LocalCliProviderConfig
  ) {}

  private async invoke(
    stage: CompiledStage,
    prompt: string,
    role: ResolvedRoleContext,
    runtime: AdapterRuntimeContext,
    logName: string,
    execution?: ExecutionTargetConfig
  ): Promise<{ text: string; durationMs: number; logFile: string; mappings: string[] }> {
    const artifactsDir = path.join(runtime.readOnlyScratch ?? runtime.runDir, "compiled-profiles");
    const compiled = compileRoleForLocalCli({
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
    const args = compiled.args.map((a) =>
      a.replace(/\{\{(prompt|worktree)\}\}/g, (_, key) => key === "prompt" ? prompt : runtime.worktreePath)
    );
    const stdin = compiled.stdinPrompt ? prompt : undefined;

    const outStage = stage === "review" ? "verify" : stage;
    let streamedAny = false;
    const { result, call } = await tracedExec({
      runtime, stage: outStage, providerId: this.providerId, role: role.roleName,
      codex: this.config.preset === "codex",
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
        if (!chunk) return;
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
        if (!chunk) return;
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
      let extracted = result.stdout;
      if (compiled.outputFilePath && result.exitCode === 0) {
        const output = fs.lstatSync(compiled.outputFilePath, { throwIfNoEntry: false });
        if (!output?.isFile() || output.nlink !== 1 || output.size > 16 * 1024 * 1024) {
          throw new Error("Codex did not produce a valid last message");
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
          runtime.reviewIsolation ? "args: isolated review" : `args: ${JSON.stringify(args)}`,
          `mappings: ${compiled.appliedMappings.join(", ")}`,
          `exitCode: ${result.exitCode}`,
          `timedOut: ${result.timedOut}`,
          `modeUsed: ${result.modeUsed}`,
          `durationMs: ${result.durationMs}`,
          "--- EXTRACTED ---",
          extracted,
          "--- STDOUT ---",
          result.stdout,
          "--- STDERR ---",
          result.stderr,
        ].join("\n")
      );

      const unwrapped = unwrapCliTextOutput(extracted, stage);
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
    const prompt = buildBuildPrompt(req, false) +
      "\nIf a required input or approval is missing, stop before editing. Return SF_WAITING_INPUTS alone on the first line, then explain the missing decision. Otherwise omit this marker.";
    const role = req.role ?? fallbackRoleContext("builder");
    const res = await this.invoke(
      "build",
      prompt,
      role,
      req.runtime,
      `local-cli-build-r${req.round}-${this.providerId}.log`,
      req.execution
    );
    const needsInput = /^SF_WAITING_INPUTS(?:\r?\n|$)/.test(res.text.trim());
    return {
      ...(needsInput ? { needsInput } : {}),
      providerId: this.providerId,
      ...(req.execution?.model ? { model: req.execution.model } : {}),
      ...(req.execution?.reasoningEffort ? { reasoningEffort: req.execution.reasoningEffort } : {}),
      summary:
        res.text.slice(0, 300) ||
        `Local CLI '${this.providerId}' (${this.config.preset}) completed round ${req.round}`,
      operationsApplied: needsInput ? [] : [`local-cli:${this.config.preset}`],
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
