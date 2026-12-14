import fs from "node:fs";
import path from "node:path";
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
 */
function unwrapCliTextOutput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return trimmed;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof parsed.result === "string" && parsed.result.trim()) return parsed.result;
    if (typeof parsed.response === "string") {
      if (parsed.response.trim()) return parsed.response;
      if (Array.isArray(parsed.denied_actions) && parsed.denied_actions.length > 0) {
        throw new Error(
          `CLI headless execution returned empty response due to denied_actions: ${JSON.stringify(parsed.denied_actions)}`
        );
      }
    }
    if (typeof parsed.text === "string" && parsed.text.trim()) return parsed.text;
  } catch (err) {
    if (err instanceof Error && err.message.includes("denied_actions")) {
      throw err;
    }
  }
  return trimmed;
}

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
    const artifactsDir = path.join(runtime.runDir, "compiled-profiles");
    const compiled = compileRoleForLocalCli({
      provider: this.config,
      role,
      stage,
      worktreePath: runtime.worktreePath,
      artifactsDir,
      execution,
    });

    const args = compiled.args.map((a) =>
      a.replace(/\{\{prompt\}\}/g, prompt).replace(/\{\{worktree\}\}/g, runtime.worktreePath)
    );
    const stdin = compiled.stdinPrompt ? prompt : undefined;

    const outStage = stage === "review" ? "verify" : stage;
    let streamedAny = false;
    const { result, call } = await tracedExec({
      runtime, stage: outStage, providerId: this.providerId, role: role.roleName,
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
      if (compiled.outputFilePath && fs.existsSync(compiled.outputFilePath)) {
        const fileText = fs.readFileSync(compiled.outputFilePath, "utf8").trim();
        if (fileText) extracted = fileText;
      }

      const unwrapped = unwrapCliTextOutput(extracted);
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

      const logFile = path.join(runtime.logsDir, logName);
      fs.writeFileSync(
        logFile,
        [
          `preset: ${this.config.preset}`,
          `command: ${compiled.command}`,
          `args: ${JSON.stringify(args)}`,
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
        ].join("\n"),
        "utf8"
      );

      if (result.timedOut) {
        throw new Error(
          `Local CLI provider '${this.providerId}' (${this.config.preset}) timed out after ${this.config.timeoutSec ?? 300}s`
        );
      }
      if (result.exitCode !== 0) {
        throw new Error(
          `Local CLI provider '${this.providerId}' (${this.config.preset}) exited ${result.exitCode}: ${(result.stderr || result.stdout).slice(0, 400)}`
        );
      }
      call.done(unwrapped);
      return {
        text: unwrapped,
        durationMs: result.durationMs,
        logFile,
        mappings: compiled.appliedMappings,
      };
    } catch (error) {
      throw call.fail(error, result.timedOut ? "provider_timeout" : "provider_failed");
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
    const prompt = buildBuildPrompt(req, false);
    const role = req.role ?? fallbackRoleContext("builder");
    const res = await this.invoke(
      "build",
      prompt,
      role,
      req.runtime,
      `local-cli-build-r${req.round}-${this.providerId}.log`,
      req.execution
    );
    return {
      providerId: this.providerId,
      ...(req.execution?.model ? { model: req.execution.model } : {}),
      ...(req.execution?.reasoningEffort ? { reasoningEffort: req.execution.reasoningEffort } : {}),
      summary:
        res.text.slice(0, 300) ||
        `Local CLI '${this.providerId}' (${this.config.preset}) completed round ${req.round}`,
      operationsApplied: [`local-cli:${this.config.preset}`],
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
    const parsed = extractJsonObject<{
      approved?: boolean;
      summary?: string;
      blockers?: string[];
      suggestions?: string[];
    }>(res.text);
    return {
      providerId: this.providerId,
      ...(req.execution?.model ? { model: req.execution.model } : {}),
      ...(req.execution?.reasoningEffort ? { reasoningEffort: req.execution.reasoningEffort } : {}),
      approved: Boolean(parsed.approved),
      summary: parsed.summary ?? "",
      blockers: Array.isArray(parsed.blockers) ? parsed.blockers : [],
      suggestions: Array.isArray(parsed.suggestions) ? parsed.suggestions : [],
      durationMs: res.durationMs,
    };
  }
}
