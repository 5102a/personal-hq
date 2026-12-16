import { sha256 } from "../verifier/evidence.js";
import { roleLogPath, writeRoleLog } from "./logs.js";
import { withTimeout } from "../exec/deadline.js";
import fs from "node:fs";
import path from "node:path";
import { InvalidReviewDecision, parseReviewDecision } from "./review.js";
import type {
  BuildOutcome,
  ExecutionPlan,
  FileOperation,
  OpenAICompatibleProviderConfig,
  ReviewOutcome,
} from "../types.js";
import { ToolCall, tracedPatch } from "./trace.js";
import {
  buildBuildPrompt,
  buildPlanPrompt,
  buildReviewPrompt,
  extractJsonObject,
} from "./prompts.js";
import type { AgentAdapter, BuildRequest, PlanRequest, ReviewRequest } from "./types.js";

function readDotEnvKey(appRoot: string, keyName: string): string | undefined {
  for (const filename of [".env.local", ".env"]) {
    const candidate = path.join(appRoot, filename);
    if (!fs.existsSync(candidate)) continue;
    const lines = fs.readFileSync(candidate, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const k = trimmed.slice(0, eq).trim();
      if (k === keyName) {
        return trimmed
          .slice(eq + 1)
          .trim()
          .replace(/^["']|["']$/g, "");
      }
    }
  }
  return undefined;
}

export class OpenAICompatibleAdapter implements AgentAdapter {
  constructor(
    public readonly providerId: string,
    private readonly config: OpenAICompatibleProviderConfig,
    private readonly appRoot: string
  ) {}

  private resolveApiKey(): string | undefined {
    if (!this.config.apiKeyEnv) return undefined;
    return process.env[this.config.apiKeyEnv] ?? readDotEnvKey(this.appRoot, this.config.apiKeyEnv);
  }

  private async chatCompletion(
    req: PlanRequest | BuildRequest | ReviewRequest,
    stage: "plan" | "build" | "verify",
    systemPrompt: string,
    userPrompt: string
  ): Promise<{ content: string; model: string }> {
    const { execution } = req;
    const base = this.config.baseUrl.replace(/\/+$/, "");
    const url = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
    const apiKey = this.resolveApiKey();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(this.config.extraHeaders ?? {}),
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const model = execution?.model?.trim() || this.config.model;
    const timeoutMs = Math.ceil((this.config.timeoutSec ?? 120) * 1000);
    const body: Record<string, unknown> = {
      model,
      temperature: this.config.temperature ?? 0.2,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    };
    if (execution?.reasoningEffort && execution.reasoningEffort !== "none") {
      body.reasoning_effort = execution.reasoningEffort;
    }
    if (this.config.maxTokens) {
      body.max_tokens = this.config.maxTokens;
    }

    const payload = JSON.stringify(body);
    const call = new ToolCall({
      runtime: req.runtime, stage, providerId: this.providerId, role: req.role?.roleName, model,
    }, "openai.chat-completions", payload);
    let rejected = false;
    try {
      const resp = await fetch(url, {
        method: "POST", headers, body: payload, signal: withTimeout(req.runtime.signal, timeoutMs),
      });
      if (req.runtime.reviewIsolation) req.runtime.reviewIsolation.dispatched = true;
      if (!resp.ok) {
        rejected = [400, 401, 403, 404, 405, 413, 415, 422, 429].includes(resp.status);
        const errText = await resp.text().catch(() => "");
        throw new Error(
          `Provider '${this.providerId}' HTTP ${resp.status} from ${url}: ${errText.slice(0, 400)}`
        );
      }

      const data = (await resp.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; cost_usd?: number };
      };
      const content = data.choices?.[0]?.message?.content;
      if (!content || typeof content !== "string") {
        if (stage === "verify") throw new InvalidReviewDecision();
        throw new Error(`Provider '${this.providerId}' returned empty completion content`);
      }
      const tokens = (value?: number) =>
        value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
      const usd = data.usage?.cost_usd;
      call.done(content, {
        costUsd: typeof usd === "number" && Number.isFinite(usd) && usd >= 0 ? usd : undefined,
        tokensIn: tokens(data.usage?.prompt_tokens),
        tokensOut: tokens(data.usage?.completion_tokens),
      });
      return { content, model };
    } catch (error) {
      throw call.fail(error, rejected ? "provider_rejected" : undefined, rejected);
    }
  }

  async plan(req: PlanRequest): Promise<ExecutionPlan> {
    const prompt = buildPlanPrompt(req);
    const { content: raw, model } = await this.chatCompletion(
      req, "plan",
      "You are a precise software architect. Always respond with valid JSON only.",
      prompt
    );
    req.runtime.onOutput?.({
      stage: "plan",
      role: req.role?.roleName ?? "planner",
      providerId: this.providerId,
      model,
      ...(req.execution?.reasoningEffort ? { reasoningEffort: req.execution.reasoningEffort } : {}),
      stream: "text",
      text: raw,
      final: true,
    });
    writeRoleLog(roleLogPath(req.runtime, `plan-${this.providerId}.txt`), raw);
    const parsed = extractJsonObject<{
      summary?: string;
      steps?: string[];
      plannedFiles?: string[];
      risks?: string[];
    }>(raw);

    return {
      summary: parsed.summary ?? "Execution plan generated",
      steps: Array.isArray(parsed.steps) ? parsed.steps : [],
      plannedFiles: Array.isArray(parsed.plannedFiles) ? parsed.plannedFiles : [],
      risks: Array.isArray(parsed.risks) ? parsed.risks : [],
      providerId: this.providerId,
      model,
      ...(req.execution?.reasoningEffort ? { reasoningEffort: req.execution.reasoningEffort } : {}),
      createdAt: new Date().toISOString(),
    };
  }

  async build(req: BuildRequest): Promise<BuildOutcome> {
    const started = Date.now();
    const prompt = buildBuildPrompt(req, true);
    const { content: raw, model } = await this.chatCompletion(
      req, "build",
      "You are a disciplined software engineer. Output ONLY valid JSON file operations.",
      prompt
    );
    req.runtime.onOutput?.({
      stage: "build",
      role: req.role?.roleName ?? "builder",
      providerId: this.providerId,
      model,
      ...(req.execution?.reasoningEffort ? { reasoningEffort: req.execution.reasoningEffort } : {}),
      stream: "text",
      text: raw,
      final: true,
    });
    const rawLogPath = roleLogPath(req.runtime, `build-r${req.round}-${this.providerId}.txt`);
    writeRoleLog(rawLogPath, raw);

    const parsed = extractJsonObject<{
      summary?: string;
      operations?: FileOperation[];
    }>(raw);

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
      model,
      ...(req.execution?.reasoningEffort ? { reasoningEffort: req.execution.reasoningEffort } : {}),
      summary: parsed.summary ?? `Applied ${applied.length} file operations`,
      operationsApplied: applied,
      rawLogPath,
      durationMs: Date.now() - started,
    };
  }

  async review(req: ReviewRequest): Promise<ReviewOutcome> {
    const started = Date.now();
    const prompt = buildReviewPrompt(req);
    const { content: raw, model } = await this.chatCompletion(
      req, "verify",
      "You are an independent code reviewer. Output ONLY valid JSON.",
      prompt
    );
    req.runtime.onOutput?.({
      stage: "verify",
      role: req.role?.roleName ?? "reviewer",
      providerId: this.providerId,
      model,
      ...(req.execution?.reasoningEffort ? { reasoningEffort: req.execution.reasoningEffort } : {}),
      stream: "text",
      text: raw,
      final: true,
    });
    const isolation = req.runtime.reviewIsolation;
    if (isolation && sha256(prompt) === isolation.promptDigest) isolation.confirmed = "artifact";
    writeRoleLog(roleLogPath(req.runtime, `review-${this.providerId}.txt`), raw);
    return {
      providerId: this.providerId,
      model,
      ...(req.execution?.reasoningEffort ? { reasoningEffort: req.execution.reasoningEffort } : {}),
      ...parseReviewDecision(raw),
      durationMs: Date.now() - started,
    };
  }
}
