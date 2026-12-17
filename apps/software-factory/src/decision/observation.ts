import { isDeepStrictEqual } from "node:util";
import { flowDigest, opaqueRef } from "../compositions/definition.js";
import type { FlowNode, FlowResult, FlowRun, FlowRunScope } from "../compositions/types.js";
import { validDecisionExpiry } from "../delivery/approvals.js";
import type { AdrRecord } from "../types.js";
import { autonomyAdrDigest, evaluateAutonomy, type AutonomyInput, type AutonomyPolicy } from "./autonomy.js";

export interface ObservationBinding extends FlowRunScope {
  nodePath: string;
  planDigest: string;
  attempt: number;
  evidenceRef: string;
  evidenceDigest: string;
}

export interface ObservationException extends ObservationBinding {
  source: "human";
  decision: "approved" | "rejected";
  interventionRef: string;
  expiresAt: string;
}

export interface ObservationAutonomy {
  policy: AutonomyPolicy;
  adrs: readonly AdrRecord[];
  pipelineId?: string;
  roleId?: string;
  stage?: string;
  tags?: readonly string[];
  agent?: (binding: ObservationBinding, signal: AbortSignal) => Promise<AutonomyInput["agent"]>;
  exception?: (binding: ObservationBinding) => ObservationException | undefined;
}

export function observationVersion(config: ObservationAutonomy): string {
  const { policy, adrs, pipelineId, roleId, stage, tags } = config;
  const revisions = adrs.filter(a => Object.hasOwn(policy.pins, a.id)).map(autonomyAdrDigest).sort();
  return flowDigest({ policy, revisions, pipelineId, roleId, stage, tags });
}

async function askAgent(
  config: ObservationAutonomy, binding: ObservationBinding, signal: AbortSignal, deadline: number,
): Promise<AutonomyInput["agent"]> {
  if (!config.agent || signal.aborted || Date.now() >= deadline) return;
  const timer = new AbortController();
  const stop = AbortSignal.any([signal, timer.signal]);
  const timeout = setTimeout(() => timer.abort(), Math.min(deadline - Date.now(), 2_147_483_647));
  try {
    const aborted = new Promise<undefined>(resolve => stop.addEventListener("abort", () => resolve(undefined), { once: true }));
    return await Promise.race([config.agent({ ...binding }, stop), aborted]);
  } catch {
    return;
  } finally {
    clearTimeout(timeout);
  }
}

export async function resolveObservation(
  config: ObservationAutonomy, run: FlowRun, leaf: FlowNode, success: FlowResult, proofDigest: string,
  signal: AbortSignal, deadline: number,
): Promise<FlowResult> {
  const { factoryId, projectId, rootRunId, plan } = run;
  const { policy, adrs, pipelineId, roleId, stage, tags } = config;
  const { nodePath } = leaf;
  const attempt = run.nodes.find(n => n.nodePath === nodePath)?.attempts.at(-1);
  if (!attempt || !success.evidenceRef || success.status !== "succeeded" || leaf.op !== "observe") {
    throw new Error("Expected a verified observation attempt");
  }
  const scope = { factoryId, projectId, rootRunId, nodePath, planDigest: plan.planDigest,
    attempt: attempt.attempt, evidenceRef: success.evidenceRef };
  const evidenceDigest = flowDigest([scope, attempt.inputDigest, proofDigest, observationVersion(config)]);
  const binding = { ...scope, evidenceDigest };
  const input: AutonomyInput = {
    factoryId, projectId, pipelineId, roleId, stage, tags, policy, adrs, evidenceDigest,
    boundary: "ordinary", riskLevel: plan.riskLevel ?? "yellow", evidence: "passed",
  };
  let result = evaluateAutonomy(input);
  if (result.status === "agent") {
    if (attempt.autonomy?.status === "human" && attempt.autonomy.evidenceDigest === evidenceDigest) {
      result = attempt.autonomy;
    } else {
      const agent = await askAgent(config, binding, signal, deadline);
      result = agent ? evaluateAutonomy({ ...input, agent }) :
        { ...result, status: "human", reason: "AGENT_UNAVAILABLE" };
    }
  }
  const autonomy = { ...result, evidenceDigest };
  const evidenceRef = success.evidenceRef;
  if (signal.aborted || (success.expiresAt !== undefined && !validDecisionExpiry(success.expiresAt))) {
    return { status: "waiting_input", issue: {
      code: "ADR_STALE_EVIDENCE", owner: "project", nextAction: "Refresh the observation before deciding.",
    } };
  }
  if (result.status === "allow") return { ...success, autonomy };
  if (result.status === "deny") return {
    status: "failed", evidenceRef, autonomy, issue: {
      code: result.reason.startsWith("ADR_") ? result.reason : "ADR_DENIED",
      owner: "maintainer", nextAction: "Resolve the blocking policy and preview a new plan.",
    },
  };
  const wait = (code: string): FlowResult => ({
    status: "waiting_approval", evidenceRef, autonomy, issue: {
      code, owner: "approver", nextAction: "Review this observation and provide a current, bound human decision.",
    },
  });
  try {
    const proof = config.exception?.({ ...binding });
    if (!proof) return wait(result.reason.startsWith("ADR_") ? result.reason : "ADR_" + result.reason);
    const { source, decision, expiresAt, interventionRef, ...bound } = proof;
    if (source !== "human" || !isDeepStrictEqual(binding, bound) || !opaqueRef(interventionRef) ||
        !validDecisionExpiry(expiresAt) || (decision !== "approved" && decision !== "rejected")) {
      return wait("ADR_EXCEPTION_INVALID");
    }
    if (decision === "rejected") return {
      status: "failed", evidenceRef, autonomy, interventionRef,
      issue: { code: "ADR_HUMAN_REJECTED", owner: "approver", nextAction: "Address the rejection and replan." },
    };
    return {
      ...success, autonomy, interventionRef,
      expiresAt: success.expiresAt && Date.parse(success.expiresAt) < Date.parse(expiresAt) ? success.expiresAt : expiresAt,
    };
  } catch {
    return wait("ADR_EXCEPTION_INVALID");
  }
}
