import fs from "node:fs";
import path from "node:path";
import type {
  BuildOutcome,
  ExecutionPlan,
  ExecutionTargetConfig,
  FileOperation,
  OpenAICompatibleProviderConfig,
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
    systemPrompt: string,
    userPrompt: string,
    execution?: ExecutionTargetConfig
  ): Promise<{ content: string; model: string }> {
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

    const resp = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      throw new Error(
        `Provider '${this.providerId}' HTTP ${resp.status} from ${url}: ${errText.slice(0, 400)}`
      );
    }

    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error(`Provider '${this.providerId}' returned empty completion content`);
    }
    return { content, model };
  }

  async plan(req: PlanRequest): Promise<ExecutionPlan> {
    const prompt = buildPlanPrompt(req);
    const { content: raw, model } = await this.chatCompletion(
      "You are a precise software architect. Always respond with valid JSON only.",
      prompt,
      req.execution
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
    fs.writeFileSync(path.join(req.runtime.logsDir, `plan-${this.providerId}.txt`), raw, "utf8");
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
      "You are a disciplined software engineer. Output ONLY valid JSON file operations.",
      prompt,
      req.execution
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
    const rawLogPath = path.join(req.runtime.logsDir, `build-r${req.round}-${this.providerId}.txt`);
    fs.writeFileSync(rawLogPath, raw, "utf8");

    const parsed = extractJsonObject<{
      summary?: string;
      operations?: FileOperation[];
    }>(raw);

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
      "You are an independent code reviewer. Output ONLY valid JSON.",
      prompt,
      req.execution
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
    fs.writeFileSync(path.join(req.runtime.logsDir, `review-${this.providerId}.txt`), raw, "utf8");
    const parsed = extractJsonObject<{
      approved?: boolean;
      summary?: string;
      blockers?: string[];
      suggestions?: string[];
    }>(raw);

    return {
      providerId: this.providerId,
      model,
      ...(req.execution?.reasoningEffort ? { reasoningEffort: req.execution.reasoningEffort } : {}),
      approved: Boolean(parsed.approved),
      summary: parsed.summary ?? "",
      blockers: Array.isArray(parsed.blockers) ? parsed.blockers : [],
      suggestions: Array.isArray(parsed.suggestions) ? parsed.suggestions : [],
      durationMs: Date.now() - started,
    };
  }
}
