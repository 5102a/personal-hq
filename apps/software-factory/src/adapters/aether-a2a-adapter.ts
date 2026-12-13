import fs from "node:fs";
import path from "node:path";
import { AetherHubClient, extractTextFromA2aTask } from "../aether/hub-client.js";
import { buildA2aRoleMetadata } from "../profiles/compiler.js";
import type {
  AetherA2aProviderConfig,
  AetherHubConfig,
  BuildOutcome,
  ExecutionPlan,
  FileOperation,
  ReviewOutcome,
} from "../types.js";
import { applyFileOperations } from "../workspace/patch-applier.js";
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

  async plan(req: PlanRequest): Promise<ExecutionPlan> {
    const prompt = buildPlanPrompt(req);
    const task = await this.hub.sendMessage({
      peer: this.config.peer,
      agentId: this.config.agentId,
      text: prompt,
      traceId: req.runtime.runId,
      timeoutSec: this.config.timeoutSec ?? 300,
      metadata: req.role ? buildA2aRoleMetadata(req.role, "plan") : undefined,
    });

    const text = extractTextFromA2aTask(task);
    fs.writeFileSync(
      path.join(req.runtime.logsDir, `aether-plan-${this.providerId}.json`),
      JSON.stringify({ target: this.targetLabel(), task, extractedText: text }, null, 2),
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
      createdAt: new Date().toISOString(),
    };
  }

  async build(req: BuildRequest): Promise<BuildOutcome> {
    const started = Date.now();
    const remoteMode = this.config.remoteMode ?? "patch";
    const prompt = buildBuildPrompt(req, remoteMode === "patch");

    const task = await this.hub.sendMessage({
      peer: this.config.peer,
      agentId: this.config.agentId,
      text: prompt,
      traceId: req.runtime.runId,
      timeoutSec: this.config.timeoutSec ?? 600,
      metadata: {
        ...(req.role ? buildA2aRoleMetadata(req.role, "build") : {}),
        remoteMode,
        round: req.round,
      },
    });

    const text = extractTextFromA2aTask(task);
    const rawLogPath = path.join(req.runtime.logsDir, `aether-build-r${req.round}-${this.providerId}.json`);
    fs.writeFileSync(
      rawLogPath,
      JSON.stringify({ target: this.targetLabel(), remoteMode, task, extractedText: text }, null, 2),
      "utf8"
    );

    if (remoteMode === "native") {
      return {
        providerId: this.providerId,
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
    const applied = applyFileOperations({
      worktreePath: req.runtime.worktreePath,
      operations: ops,
      allowedPaths: req.specView.scope.allowedPaths,
      forbiddenPaths: req.specView.scope.forbiddenPaths,
      enforceScopePreWrite: true,
    });

    return {
      providerId: this.providerId,
      summary: parsed.summary ?? `Applied ${applied.length} remote patch operations from ${this.targetLabel()}`,
      operationsApplied: applied,
      rawLogPath,
      durationMs: Date.now() - started,
    };
  }

  async review(req: ReviewRequest): Promise<ReviewOutcome> {
    const started = Date.now();
    const prompt = buildReviewPrompt(req);
    const task = await this.hub.sendMessage({
      peer: this.config.peer,
      agentId: this.config.agentId,
      text: prompt,
      traceId: req.runtime.runId,
      timeoutSec: this.config.timeoutSec ?? 300,
      metadata: req.role ? buildA2aRoleMetadata(req.role, "review") : undefined,
    });

    const text = extractTextFromA2aTask(task);
    fs.writeFileSync(
      path.join(req.runtime.logsDir, `aether-review-${this.providerId}.json`),
      JSON.stringify({ target: this.targetLabel(), task, extractedText: text }, null, 2),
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
      approved: Boolean(parsed.approved),
      summary: parsed.summary ?? "",
      blockers: Array.isArray(parsed.blockers) ? parsed.blockers : [],
      suggestions: Array.isArray(parsed.suggestions) ? parsed.suggestions : [],
      durationMs: Date.now() - started,
    };
  }
}
