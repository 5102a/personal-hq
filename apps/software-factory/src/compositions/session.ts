import fs from "node:fs";
import path from "node:path";
import { resolveRoleDefinition } from "../config/loader.js";
import { validDecisionExpiry } from "../delivery/approvals.js";
import { loadRunState } from "../engine/gate.js";
import { resolveInputs, staleChecks } from "../engine/inputs.js";
import { runSnapshot } from "../engine/snapshot.js";
import type { SoftwareFactoryKernel } from "../kernel/kernel.js";
import { digest } from "../state/actions.js";
import type { RunReceipt } from "../types.js";
import type { FlowContext } from "./context.js";
import { flowDigest } from "./definition.js";
import { sessionOwner } from "./ownership.js";
import type { FlowProbe } from "./runtime.js";
import type { FlowNode, FlowResult, FlowRun, FlowRunScope } from "./types.js";

export interface FlowSessionBinding extends FlowRunScope {
  requirementId: string;
  specId: string;
  pipeline: string;
  sourceRevision: string;
  definitionRef: string;
  planDigest: string;
  policyDigest: string;
  nodePath: string;
  sessionId: string;
}

export interface FlowSessionHost {
  authorize(binding: FlowSessionBinding): (FlowSessionBinding & { expiresAt: string }) | undefined;
}

export function sessionIdFor(run: FlowRun, node: FlowNode) {
  return "session-" + flowDigest([run.factoryId, run.projectId, run.rootRunId, node.nodePath]);
}

function result(status: FlowResult["status"], code: string, nextAction: string): FlowResult {
  return { status, issue: { code, owner: "operator", nextAction } };
}

function unknown() {
  return result("reconciling", "SESSION_UNKNOWN", "Check the original session and its receipt. Do not dispatch it again.");
}

function independent(ctx: FlowContext) {
  const pipeline = ctx.order!.pipeline;
  const providers = (stage: "builder" | "reviewer") => {
    const role = pipeline?.roles?.[stage] ?? stage;
    return resolveRoleDefinition(ctx.config, role, pipeline?.roleOverrides?.[role] ??
      pipeline?.roleOverrides?.[stage], path.dirname(ctx.factory.configPath)).providers;
  };
  const builder = providers("builder");
  return !providers("reviewer").some(id => builder.includes(id));
}

function admission(ctx: FlowContext, run: FlowRun, node: FlowNode, host?: FlowSessionHost): FlowResult | undefined {
  const { plan, rootRunId, projectId, factoryId } = run;
  const { specId, requirementId } = plan.request;
  const { order, pipelineId, riskLevel } = ctx;
  if (!order || !ctx.specPath || !specId || !pipelineId || !plan.sourceRevision || plan.request.goal !== "develop" ||
      node.pipeline !== pipelineId || order.metadata.id !== specId || order.project !== projectId ||
      order.metadata.requirementId !== requirementId || ctx.commitMode !== "verify-only" || riskLevel === "red" ||
      order.metadata.riskLevel !== riskLevel || plan.policyDigest !== ctx.policyDigest || !ctx.factory.enabled ||
      order.gates.review?.enabled === false || order.gates.review?.requireApprove === false || !independent(ctx)) {
    return result("failed", "SESSION_POLICY", "Bind the original work order, verify-only policy and an independent reviewer.");
  }
  if (ctx.resolveSource() !== plan.sourceRevision) {
    return result("failed", "CANDIDATE_CHANGED", "Preview the new baseline.");
  }
  const binding: FlowSessionBinding = {
    factoryId, projectId, rootRunId, requirementId, specId, pipeline: pipelineId,
    sourceRevision: plan.sourceRevision, definitionRef: node.definitionRef, nodePath: node.nodePath,
    planDigest: plan.planDigest, policyDigest: plan.policyDigest, sessionId: sessionIdFor(run, node),
  };
  const grant = host?.authorize({ ...binding });
  if (grant) {
    const { expiresAt, ...scope } = grant;
    if (validDecisionExpiry(expiresAt) && flowDigest(scope) === flowDigest(binding)) return;
  }
  return result("waiting_input", "SESSION_AUTHORIZATION_REQUIRED", "Obtain a current host grant for this exact session.");
}

// Only the original engine may decide approval, resume execution or write the child receipt.
function readSession(ctx: FlowContext, run: FlowRun, node: FlowNode): FlowResult & { executionMs?: number } {
  const id = sessionIdFor(run, node);
  const dir = path.join(ctx.factory.runsDir, id);
  try {
    if (!ctx.order || !fs.lstatSync(dir).isDirectory() || !fs.lstatSync(path.join(dir, "state.json")).isFile()) return unknown();
    const state = loadRunState(dir);
    const matches = (data: typeof state | RunReceipt) => data.runId === id && data.factoryId === run.factoryId &&
      data.projectId === run.projectId && data.specId === run.plan.request.specId &&
      data.requirementId === run.plan.request.requirementId && data.pipelineId === node.pipeline;
    if (!matches(state) || state.specPath !== ctx.specPath || state.configPath !== ctx.factory.configPath ||
        fs.realpathSync(state.targetRepo) !== fs.realpathSync(ctx.repo)) return unknown();
    if (state.status === "running") return result("reconciling", "SESSION_RUNNING", "Wait for the original session to settle.");
    const file = path.join(dir, "receipt.json");
    if (!fs.lstatSync(file).isFile()) return unknown();
    const receipt = JSON.parse(fs.readFileSync(file, "utf8")) as RunReceipt;
    if (!matches(receipt) || receipt.status !== state.status || receipt.startedAt !== state.startedAt ||
        flowDigest([receipt.wait, receipt.checks, receipt.review, receipt.operatorActions]) !==
        flowDigest([state.wait, state.lastChecks, state.lastReview, state.operatorActions])) return unknown();
    const evidenceRef = digest(receipt);
    const sessionActions = (state.operatorActions ?? []).map((action, index) => digest([id, action, index]))
      .filter((_, index) => !run.cancelRequested || state.operatorActions![index] !== "cancel");
    const record = (r: FlowResult) => ({ ...r, evidenceRef, sessionActions, executionMs: receipt.executionMs });
    if (receipt.status === "paused_for_approval") {
      return record(result("waiting_approval", "SESSION_APPROVAL", "Resolve the existing approval on the original session."));
    }
    if (receipt.status === "waiting_inputs") {
      return record(result("waiting_input", "SESSION_INPUTS", receipt.wait?.reason === "builder_input"
        ? "Resolve the builder request and start a new plan." : "Supply the missing inputs to the original session."));
    }
    if (receipt.status !== "passed") {
      const code = state.operatorActions?.includes("reject") ? "APPROVAL_REJECTED" :
        receipt.status === "cancelled" ? "SESSION_CANCELLED" : "SESSION_FAILED";
      return record(result("failed", code, "Inspect the original session before starting a new plan."));
    }
    const order = ctx.order;
    const { gaps, versions } = resolveInputs(order, ctx.project);
    const checks = (["deterministic", "holdout"] as const).flatMap(layer =>
      (order.gates[layer] ?? []).map(check => receipt.checks.find(c => c.name === check.name && c.layer === layer)));
    if (state.baseSha !== run.plan.sourceRevision || state.baseSha !== ctx.resolveSource() ||
        (run.plan.cycleId && (state.checkpoint?.cycleId !== run.plan.cycleId ||
          flowDigest(state.checkpoint) !== flowDigest(receipt.checkpoint ?? null))) ||
        runSnapshot(state, order, ctx.config, ctx.pipeline) !== state.inputDigest ||
        gaps.length || flowDigest(versions) !== flowDigest(state.inputVersions ?? {}) ||
        staleChecks(receipt.checks, ctx.project).length || !receipt.review?.approved ||
        receipt.workspace.commitSha || state.commitSha || receipt.workspace.scopeViolations.length ||
        receipt.evidence?.local !== "passed" || !checks.length || checks.some(c => !c?.passed) ||
        receipt.checks.some(c => !c.passed || c.timedOut || c.exitCode !== 0)) {
      return record(result("failed", "SESSION_EVIDENCE_INVALID", "Recheck required checks, review, scope and source binding."));
    }
    if (!receipt.workspace.changedFiles.length) {
      return record(result("failed", "SESSION_NO_CHANGES", "Confirm the intended source change before claiming development completion."));
    }
    return record({ status: "succeeded", outputs: { receipt: evidenceRef } });
  } catch {
    return unknown();
  }
}

export function probeSession(ctx: FlowContext, run: FlowRun, node: FlowNode, host?: FlowSessionHost): FlowProbe {
  const attempt = run.nodes.find(n => n.nodePath === node.nodePath)?.attempts.at(-1);
  const inputDigest = run.plan.planDigest;
  if (attempt) {
    return { inputDigest, session: attempt.sessionId === sessionIdFor(run, node) ? readSession(ctx, run, node) : unknown() };
  }
  const gap = fs.existsSync(path.join(ctx.factory.runsDir, sessionIdFor(run, node)))
    ? result("failed", "SESSION_CONFLICT", "An unbound session already exists.") : admission(ctx, run, node, host);
  return { inputDigest, gap, resourceKey: "repository-" + flowDigest(fs.realpathSync(ctx.repo)) };
}

export async function executeSession(
  kernel: SoftwareFactoryKernel, ctx: FlowContext, run: FlowRun, node: FlowNode, signal: AbortSignal, host?: FlowSessionHost,
): Promise<FlowResult> {
  const id = sessionIdFor(run, node);
  const attempt = run.nodes.find(n => n.nodePath === node.nodePath)?.attempts.at(-1);
  if (attempt?.sessionId !== id) return unknown();
  const cancel = () => kernel.sessions.cancel(id, run.factoryId).catch(() => undefined);
  if (run.cancelRequested) {
    const child = readSession(ctx, run, node);
    if (child.status === "waiting_input" || child.status === "waiting_approval" || child.issue?.code === "SESSION_RUNNING") {
      await cancel();
    }
    return readSession(ctx, run, node);
  }
  if (attempt.leaseEpoch !== 1 || fs.existsSync(path.join(ctx.factory.runsDir, id))) return readSession(ctx, run, node);
  const gap = admission(ctx, run, node, host);
  if (gap || signal.aborted) return gap ?? unknown();
  const abort = () => { void cancel(); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    await kernel.sessions.start({
      factoryId: run.factoryId, specPath: ctx.specPath!, runId: id, wait: true, [sessionOwner]: run.rootRunId,
    });
  } catch {
    // A rejected start may already have created the original session.
  } finally {
    signal.removeEventListener("abort", abort);
  }
  return readSession(ctx, run, node);
}
