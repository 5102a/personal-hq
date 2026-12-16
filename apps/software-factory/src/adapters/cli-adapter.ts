import fs from "node:fs";
import path from "node:path";
import { tracedExec } from "./trace.js";
import type {
  BuildOutcome,
  CliAgentProviderConfig,
  ExecutionPlan,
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

export class CliAgentAdapter implements AgentAdapter {
  constructor(
    public readonly providerId: string,
    private readonly config: CliAgentProviderConfig
  ) {}

  private async runCli(
    stage: "plan" | "build" | "verify",
    prompt: string,
    cwd: string,
    runtime: AdapterRuntimeContext,
    logFile: string
  ) {
    const usesPlaceholder = this.config.args.some((a) => a.includes("{{prompt}}"));
    const resolvedArgs = this.config.args.map((a) =>
      a
        .replace(/\{\{prompt\}\}/g, prompt)
        .replace(/\{\{worktree\}\}/g, runtime.worktreePath)
    );
    const stdin = this.config.stdinPrompt || !usesPlaceholder ? prompt : undefined;

    let streamedAny = false;
    const { result, call } = await tracedExec({ runtime, stage, providerId: this.providerId }, "cli-agent", prompt, {
      command: this.config.command,
      args: resolvedArgs,
      cwd,
      env: this.config.env,
      timeoutSec: this.config.timeoutSec ?? 300,
      stdin,
      mode: runtime.silentExecMode,
      pythonwPath: runtime.pythonwPath,
      onStdout: (chunk) => {
        if (!chunk) return;
        streamedAny = true;
        runtime.onOutput?.({
          stage,
          providerId: this.providerId,
          stream: "stdout",
          text: chunk,
        });
      },
      onStderr: (chunk) => {
        if (!chunk) return;
        streamedAny = true;
        runtime.onOutput?.({
          stage,
          providerId: this.providerId,
          stream: "stderr",
          text: chunk,
        });
      },
    });
    try {
      if (!streamedAny && result.stdout.trim()) {
        runtime.onOutput?.({
          stage,
          providerId: this.providerId,
          stream: "text",
          text: result.stdout,
          final: true,
        });
      }

      const combinedLog = [
        `command: ${this.config.command}`,
        `exitCode: ${result.exitCode}`,
        `timedOut: ${result.timedOut}`,
        `modeUsed: ${result.modeUsed}`,
        `durationMs: ${result.durationMs}`,
        "--- STDOUT ---",
        result.stdout,
        "--- STDERR ---",
        result.stderr,
      ].join("\n");
      fs.writeFileSync(logFile, combinedLog, "utf8");

      if (result.stoppedBy) throw new Error("CLI process stopped: " + result.stoppedBy);
      if (result.timedOut) {
        throw new Error(`CLI provider '${this.providerId}' timed out after ${this.config.timeoutSec ?? 300}s`);
      }
      if (result.exitCode !== 0) {
        throw new Error(
          `CLI provider '${this.providerId}' exited with code ${result.exitCode}: ${(result.stderr || result.stdout).slice(0, 400)}`
        );
      }
      call.done(result.stdout);
      return result;
    } catch (error) {
      throw call.processFailure(error, result);
    }
  }

  async plan(req: PlanRequest): Promise<ExecutionPlan> {
    const prompt = buildPlanPrompt(req);
    const logFile = path.join(req.runtime.logsDir, `cli-plan-${this.providerId}.log`);
    const res = await this.runCli("plan", prompt, req.runtime.worktreePath, req.runtime, logFile);
    try {
      const parsed = extractJsonObject<{
        summary?: string;
        steps?: string[];
        plannedFiles?: string[];
        risks?: string[];
      }>(res.stdout);
      return {
        summary: parsed.summary ?? "CLI plan completed",
        steps: Array.isArray(parsed.steps) ? parsed.steps : [],
        plannedFiles: Array.isArray(parsed.plannedFiles) ? parsed.plannedFiles : [],
        risks: Array.isArray(parsed.risks) ? parsed.risks : [],
        providerId: this.providerId,
        createdAt: new Date().toISOString(),
      };
    } catch {
      return {
        summary: res.stdout.trim().slice(0, 500) || "CLI plan completed",
        steps: ["Execute work order according to CLI plan output"],
        plannedFiles: [],
        risks: [],
        providerId: this.providerId,
        createdAt: new Date().toISOString(),
      };
    }
  }

  async build(req: BuildRequest): Promise<BuildOutcome> {
    const prompt = buildBuildPrompt(req, false);
    const logFile = path.join(req.runtime.logsDir, `cli-build-r${req.round}-${this.providerId}.log`);
    const res = await this.runCli("build", prompt, req.runtime.worktreePath, req.runtime, logFile);
    return {
      providerId: this.providerId,
      summary: res.stdout.trim().slice(0, 300) || `CLI agent '${this.providerId}' completed round ${req.round}`,
      operationsApplied: ["cli-direct-worktree-edit"],
      rawLogPath: logFile,
      durationMs: res.durationMs,
    };
  }

  async review(req: ReviewRequest): Promise<ReviewOutcome> {
    const prompt = buildReviewPrompt(req);
    const logFile = path.join(req.runtime.logsDir, `cli-review-${this.providerId}.log`);
    const res = await this.runCli("verify", prompt, req.runtime.worktreePath, req.runtime, logFile);
    const parsed = extractJsonObject<{
      approved?: boolean;
      summary?: string;
      blockers?: string[];
      suggestions?: string[];
    }>(res.stdout);
    return {
      providerId: this.providerId,
      approved: Boolean(parsed.approved),
      summary: parsed.summary ?? "",
      blockers: Array.isArray(parsed.blockers) ? parsed.blockers : [],
      suggestions: Array.isArray(parsed.suggestions) ? parsed.suggestions : [],
      durationMs: res.durationMs,
    };
  }
}
