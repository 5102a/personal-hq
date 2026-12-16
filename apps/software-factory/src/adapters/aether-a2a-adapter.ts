import fs from "node:fs";
import path from "node:path";
import { AetherHttpError, AetherHubClient, extractTextFromA2aTask, type A2aTask } from "../aether/hub-client.js";
import { buildA2aRoleMetadata } from "../profiles/compiler.js";
import type {
  AetherA2aProviderConfig,
  AetherHubConfig,
  BuildOutcome,
  ExecutionPlan,
  ExecutionTargetConfig,
  FileOperation,
  ReviewOutcome,
} from "../types.js";
import { beforeDispatchFailure, ToolCall, tracedPatch } from "./trace.js";
import {
  buildBuildPrompt,
  buildPlanPrompt,
  buildReviewPrompt,
  extractJsonObject,
} from "./prompts.js";
import type { AgentAdapter, BuildRequest, PlanRequest, ReviewRequest } from "./types.js";

/**
 * Adapter dispatching Plan / Build / Review tasks over AetherDesk's built-in
 * P2P A2A v0.3.0 JSON-RPC 2.0 Agent Hub (`POST /a2a/peers/{peer}/{agentId}/rpc`).
 */
export class AetherA2aAdapter implements AgentAdapter {
  private readonly hub: AetherHubClient;

  constructor(
    public readonly providerId: string,
    private readonly config: AetherA2aProviderConfig,
    hubConfig?: AetherHubConfig
  ) {
    this.hub = new AetherHubClient(hubConfig);
  }

  private targetLabel(): string {
    return `${this.config.peer ?? "local"}:${this.config.agentId}`;
  }

  private resolveExecution(execution?: ExecutionTargetConfig): ExecutionTargetConfig | undefined {
    const model = execution?.model?.trim() || this.config.model?.trim() || undefined;
    const reasoningEffort =
      execution?.reasoningEffort ??
      (this.config.reasoningEffort && this.config.reasoningEffort !== "auto"
        ? this.config.reasoningEffort
        : undefined);
    if (!model && !reasoningEffort) return undefined;
    return {
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
  }

  private async invokeA2a(
    stage: "plan" | "build" | "verify",
    roleName: string | undefined,
    runtime: PlanRequest["runtime"],
    opts: {
      text: string;
      timeoutSec: number;
      metadata?: Record<string, unknown>;
      execution?: ExecutionTargetConfig;
    }
  ): Promise<{ task: Awaited<ReturnType<AetherHubClient["sendMessageStream"]>>; text: string }> {
    const execMeta = this.resolveExecution(opts.execution);
    let streamedChars = 0;
    let task: A2aTask;
    let text: string;
    let call: ToolCall | undefined;
    let hostState: A2aTask["status"]["state"] | undefined;
    try {
      task = await this.hub.sendMessageStream({
        peer: this.config.peer,
        agentId: this.config.agentId,
        text: opts.text,
        traceId: runtime.runId,
        timeoutSec: opts.timeoutSec,
        signal: runtime.signal,
        metadata: opts.metadata,
        onDispatch: (method) => {
          // The hub retries only an explicitly unsupported streaming method.
          const previous = call?.unsupported();
          call = new ToolCall({
            runtime, stage, providerId: this.providerId, role: roleName, model: execMeta?.model,
          }, "aether.message." + method, opts.text, previous);
        },
        onTask: (taskId, state, timestamp) => {
          if (state) hostState = state;
          call?.observe(taskId, state, timestamp);
        },
        onDelta: ({ text, isFinal }) => {
          if (!text) return;
          const isStatusLine = text.startsWith("Waking ");
          if (!isStatusLine && !isFinal) {
            streamedChars += text.length;
          }
          // Avoid duplicating full final message if already streamed live
          if (isFinal && streamedChars > 0) return;
          runtime.onOutput?.({
            stage,
            role: roleName,
            providerId: this.providerId,
            ...(execMeta?.model ? { model: execMeta.model } : {}),
            ...(execMeta?.reasoningEffort ? { reasoningEffort: execMeta.reasoningEffort } : {}),
            stream: isStatusLine ? "status" : "text",
            text,
            final: isFinal,
          });
        },
      });
      if (task.status.state !== "completed") {
        throw new Error("AetherDesk task has no completion receipt");
      }
      text = extractTextFromA2aTask(task);
      call?.done(text);
    } catch (error) {
      if (!call) throw beforeDispatchFailure(error);
      const rejected = error instanceof AetherHttpError &&
        ([400, 401, 403, 404, 405, 413, 415, 422, 429, 501].includes(error.status)
          || (stage !== "build" && error.status === 503));
      const reason = rejected ? "provider_rejected" : hostState === "canceled" ? "provider_cancelled"
        : hostState === "failed" ? "provider_failed" : undefined;
      throw call.fail(error, reason, rejected);
    }
    if (streamedChars === 0 && text.trim()) {
      runtime.onOutput?.({
        stage,
        role: roleName,
        providerId: this.providerId,
        ...(execMeta?.model ? { model: execMeta.model } : {}),
        ...(execMeta?.reasoningEffort ? { reasoningEffort: execMeta.reasoningEffort } : {}),
        stream: "text",
        text,
        final: true,
      });
    }
    return { task, text };
  }

  async plan(req: PlanRequest): Promise<ExecutionPlan> {
    const prompt = buildPlanPrompt(req);
    const execMeta = this.resolveExecution(req.execution);
    const metadata = req.role
      ? buildA2aRoleMetadata(req.role, "plan", execMeta)
      : execMeta
        ? { ...execMeta, executionConfig: execMeta }
        : undefined;
    const { task, text } = await this.invokeA2a("plan", req.role?.roleName ?? "planner", req.runtime, {
      text: prompt,
      timeoutSec: this.config.timeoutSec ?? 300,
      metadata,
      execution: execMeta,
    });

    fs.writeFileSync(
      path.join(req.runtime.logsDir, `aether-plan-${this.providerId}.json`),
      JSON.stringify({ target: this.targetLabel(), execution: execMeta ?? null, task, extractedText: text }, null, 2),
      "utf8"
    );

    const parsed = extractJsonObject<{
      summary?: string;
      steps?: string[];
      plannedFiles?: string[];
      risks?: string[];
    }>(text);

    return {
      summary: parsed.summary ?? `AetherDesk A2A plan from ${this.targetLabel()}`,
      steps: Array.isArray(parsed.steps) ? parsed.steps : [],
      plannedFiles: Array.isArray(parsed.plannedFiles) ? parsed.plannedFiles : [],
      risks: Array.isArray(parsed.risks) ? parsed.risks : [],
      providerId: this.providerId,
      ...(execMeta?.model ? { model: execMeta.model } : {}),
      ...(execMeta?.reasoningEffort ? { reasoningEffort: execMeta.reasoningEffort } : {}),
      createdAt: new Date().toISOString(),
    };
  }

  async build(req: BuildRequest): Promise<BuildOutcome> {
    const started = Date.now();
    const remoteMode = this.config.remoteMode ?? "patch";
    const prompt = buildBuildPrompt(req, remoteMode === "patch");
    const execMeta = this.resolveExecution(req.execution);

    const { task, text } = await this.invokeA2a("build", req.role?.roleName ?? "builder", req.runtime, {
      text: prompt,
      timeoutSec: this.config.timeoutSec ?? 600,
      metadata: {
        ...(req.role ? buildA2aRoleMetadata(req.role, "build", execMeta) : execMeta ? { ...execMeta, executionConfig: execMeta } : {}),
        remoteMode,
        round: req.round,
      },
      execution: execMeta,
    });

    const rawLogPath = path.join(req.runtime.logsDir, `aether-build-r${req.round}-${this.providerId}.json`);
    fs.writeFileSync(
      rawLogPath,
      JSON.stringify({ target: this.targetLabel(), remoteMode, execution: execMeta ?? null, task, extractedText: text }, null, 2),
      "utf8"
    );

    if (remoteMode === "native") {
      return {
        providerId: this.providerId,
        ...(execMeta?.model ? { model: execMeta.model } : {}),
        ...(execMeta?.reasoningEffort ? { reasoningEffort: execMeta.reasoningEffort } : {}),
        summary: text.slice(0, 400) || `Remote native A2A execution completed on ${this.targetLabel()}`,
        operationsApplied: [`aether-remote-native:${this.targetLabel()}`],
        rawLogPath,
        durationMs: Date.now() - started,
      };
    }

    // remoteMode === "patch": apply returned structured operations inside local isolated worktree
    const parsed = extractJsonObject<{
      summary?: string;
      operations?: FileOperation[];
    }>(text);
    const ops = Array.isArray(parsed.operations) ? parsed.operations : [];
    const applied = tracedPatch(req, {
      worktreePath: req.runtime.worktreePath,
      operations: ops,
      allowedPaths: req.specView.scope.allowedPaths,
      forbiddenPaths: req.specView.scope.forbiddenPaths,
      enforceScopePreWrite: true,
    });

    return {
      providerId: this.providerId,
      ...(execMeta?.model ? { model: execMeta.model } : {}),
      ...(execMeta?.reasoningEffort ? { reasoningEffort: execMeta.reasoningEffort } : {}),
      summary: parsed.summary ?? `Applied ${applied.length} remote patch operations from ${this.targetLabel()}`,
      operationsApplied: applied,
      rawLogPath,
      durationMs: Date.now() - started,
    };
  }

  async review(req: ReviewRequest): Promise<ReviewOutcome> {
    const started = Date.now();
    const prompt = buildReviewPrompt(req);
    const execMeta = this.resolveExecution(req.execution);
    const metadata = req.role
      ? buildA2aRoleMetadata(req.role, "review", execMeta)
      : execMeta
        ? { ...execMeta, executionConfig: execMeta }
        : undefined;
    const { task, text } = await this.invokeA2a("verify", req.role?.roleName ?? "reviewer", req.runtime, {
      text: prompt,
      timeoutSec: this.config.timeoutSec ?? 300,
      metadata,
      execution: execMeta,
    });
    fs.writeFileSync(
      path.join(req.runtime.logsDir, `aether-review-${this.providerId}.json`),
      JSON.stringify({ target: this.targetLabel(), execution: execMeta ?? null, task, extractedText: text }, null, 2),
      "utf8"
    );

    const parsed = extractJsonObject<{
      approved?: boolean;
      summary?: string;
      blockers?: string[];
      suggestions?: string[];
    }>(text);

    return {
      providerId: this.providerId,
      ...(execMeta?.model ? { model: execMeta.model } : {}),
      ...(execMeta?.reasoningEffort ? { reasoningEffort: execMeta.reasoningEffort } : {}),
      approved: Boolean(parsed.approved),
      summary: parsed.summary ?? "",
      blockers: Array.isArray(parsed.blockers) ? parsed.blockers : [],
      suggestions: Array.isArray(parsed.suggestions) ? parsed.suggestions : [],
      durationMs: Date.now() - started,
    };
  }
}
