import { rememberAetherTask } from "../aether/task-recovery.js";
import { sha256 } from "../verifier/evidence.js";
import { roleLogPath, writeRoleLog } from "./logs.js";
import { parseReviewDecision, ReviewEvidenceError } from "./review.js";
import { AetherHttpError, AetherHubClient, extractTextFromA2aTask, type A2aTask, type A2aTaskControl } from "../aether/hub-client.js";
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
import { evaluateScope } from "../workspace/scope.js";
import { oneShotHarness } from "./harness.js";
import { beforeDispatchFailure, ToolCall, tracedPatch } from "./trace.js";
import {
  buildBuildPrompt,
  buildGoalPrompt,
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
    private readonly hubConfig?: AetherHubConfig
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
      nativeGoal?: boolean;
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
    let control: A2aTaskControl | undefined;
    let binding = "";
    let claimCancel: (() => boolean) | undefined;
    let observedId: string | undefined;
    const notify = (state: Parameters<NonNullable<typeof runtime.onNativeStatus>>[0]["state"]) => {
      if (opts.nativeGoal) runtime.onNativeStatus?.({
        state, ...(observedId ? { taskId: "task:" + sha256(observedId) } : {}),
      });
    };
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
        onDispatch: (method, taskControl, descriptorBinding) => {
          binding = descriptorBinding;
          control = taskControl;
          if (runtime.reviewIsolation) runtime.reviewIsolation.dispatched = true;
          // The hub retries only an explicitly unsupported streaming method.
          const previous = call?.unsupported();
          call = new ToolCall({
            runtime, stage, providerId: this.providerId, role: roleName, model: execMeta?.model,
          }, "aether.message." + method, opts.text, previous);
        },
        onTask: (taskId, state, timestamp) => {
          if (!observedId && typeof taskId === "string" && taskId.trim()) {
            observedId = taskId;
            if (opts.nativeGoal) {
              claimCancel = rememberAetherTask({
                runId: runtime.runId, agentId: this.config.agentId, peer: this.config.peer, hub: this.hubConfig,
              }, taskId, binding, [runtime.runDir, runtime.worktreePath, runtime.logsDir]);
            }
            notify("submitted");
          }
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
      if (opts.nativeGoal) {
        runtime.signal?.throwIfAborted();
        if (!observedId || observedId !== task.id) throw new Error("Missing native task identity");
      }
      if (task.status.state !== "completed") {
        throw new Error("AetherDesk task has no completion receipt");
      }
      text = extractTextFromA2aTask(runtime.reviewIsolation ? { ...task, history: undefined } : task);
      call?.done(text);
      notify("completed");
    } catch (error) {
      if (!call) throw beforeDispatchFailure(error);
      const rejected = error instanceof AetherHttpError &&
        ([400, 401, 403, 404, 405, 413, 415, 422, 429, 501].includes(error.status)
          || (stage !== "build" && error.status === 503));
      if (opts.nativeGoal) {
        let state = observedId ? hostState : undefined;
        if (observedId && control && state !== "failed" && state !== "canceled" && state !== "completed") {
          if (runtime.signal?.aborted && (!claimCancel || claimCancel())) {
            notify("cancel_requested");
            await control("tasks/cancel", observedId);
          }
          state = await control("tasks/get", observedId);
          if (state) call.observe(observedId, state);
        }
        const status = rejected || state === "failed" ? "failed" : state === "canceled" ? "cancel_confirmed"
          : state === "completed" ? "completed" : "unconfirmed";
        notify(status);
        // A terminal Hub state alone cannot supply a lost build result or patch.
        const reason = rejected ? "provider_rejected" : status === "cancel_confirmed" ? "provider_cancelled"
          : status === "failed" ? "provider_failed" : "provider_unconfirmed";
        throw call.fail(new Error("AetherDesk goal interrupted: " + status), reason, rejected);
      }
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

    writeRoleLog(
      roleLogPath(req.runtime, `aether-plan-${this.providerId}.json`),
      JSON.stringify({ target: this.targetLabel(), execution: execMeta ?? null, task, extractedText: text }, null, 2)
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

  readonly harness = oneShotHarness(req => this.runBuild(req, true));

  async build(req: BuildRequest): Promise<BuildOutcome> {
    return this.runBuild(req, false);
  }

  private async runBuild(req: BuildRequest, nativeGoal: boolean): Promise<BuildOutcome> {
    const started = Date.now();
    const remoteMode = this.config.remoteMode ?? "patch";
    const render = nativeGoal ? buildGoalPrompt : buildBuildPrompt;
    const prompt = render(req, remoteMode === "patch");
    const execMeta = this.resolveExecution(req.execution);

    const { task, text } = await this.invokeA2a("build", req.role?.roleName ?? "builder", req.runtime, {
      text: prompt,
      nativeGoal,
      timeoutSec: this.config.timeoutSec ?? 600,
      metadata: {
        ...(req.role ? buildA2aRoleMetadata(req.role, "build", execMeta) : execMeta ? { ...execMeta, executionConfig: execMeta } : {}),
        remoteMode,
        round: req.round,
      },
      execution: execMeta,
    });

    const rawLogPath = roleLogPath(req.runtime, `aether-build-r${req.round}-${this.providerId}.json`);
    writeRoleLog(
      rawLogPath,
      JSON.stringify(nativeGoal
        ? { remoteMode, taskId: task.id ? "task:" + sha256(task.id) : undefined,
            state: task.status.state, resultDigest: sha256(text) }
        : { target: this.targetLabel(), remoteMode, execution: execMeta ?? null, task, extractedText: text }, null, 2)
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

    return this.applyPatch(req, text, started, rawLogPath);
  }

  /** No network dispatch. The recovery caller has already claimed the original task. */
  applyPatch(req: BuildRequest, text: string, started: number, rawLogPath?: string): BuildOutcome {
    if (this.config.remoteMode === "native") throw new Error("A remote native action cannot be replayed");
    const execMeta = this.resolveExecution(req.execution);
    const parsed = extractJsonObject<{
      summary?: string;
      operations?: FileOperation[];
    }>(text);
    const ops = Array.isArray(parsed.operations) ? parsed.operations : [];
    const { allowedPaths, forbiddenPaths } = req.specView.scope;
    const role = req.role?.capabilities;
    const applied = tracedPatch(req, {
      worktreePath: req.runtime.worktreePath,
      operations: ops,
      allowedPaths,
      forbiddenPaths,
      enforceScopePreWrite: true,
    }, () => {
      const scope = evaluateScope(ops.map(op => op.path), allowedPaths, forbiddenPaths, role?.writeDirs, role?.denyDirs);
      if (!scope.ok) throw new Error("Aether patch scope violation");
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
    const isolation = req.runtime.reviewIsolation;
    if (isolation && (this.config.remoteMode ?? "patch") !== "patch") throw new ReviewEvidenceError("isolation_unavailable");
    const execMeta = this.resolveExecution(req.execution);
    const metadata = req.role
      ? buildA2aRoleMetadata(req.role, "review", execMeta)
      : execMeta
        ? { ...execMeta, executionConfig: execMeta }
        : undefined;
    const { task, text } = await this.invokeA2a("verify", req.role?.roleName ?? "reviewer", req.runtime, {
      text: prompt,
      timeoutSec: this.config.timeoutSec ?? 300,
      metadata: isolation ? { ...metadata, reviewIsolation: { mode: "artifact-only", promptDigest: isolation.promptDigest } } : metadata,
      execution: execMeta,
    });
    if (isolation) {
      const proof = task.metadata?.reviewIsolation as Record<string, unknown> | undefined;
      if (!task.history?.length && proof?.mode === "artifact-only" && proof.promptDigest === isolation.promptDigest &&
          proof.promptDigest === sha256(prompt) && proof.resultDigest === sha256(text) && proof.deniedReads === 0) {
        isolation.confirmed = "hub";
      } else isolation.denied = "hub_proof_invalid";
    }
    writeRoleLog(
      roleLogPath(req.runtime, `aether-review-${this.providerId}.json`),
      JSON.stringify({ execution: execMeta ?? null, resultDigest: sha256(text) })
    );

    return {
      providerId: this.providerId,
      ...(execMeta?.model ? { model: execMeta.model } : {}),
      ...(execMeta?.reasoningEffort ? { reasoningEffort: execMeta.reasoningEffort } : {}),
      ...parseReviewDecision(text),
      durationMs: Date.now() - started,
    };
  }
}
