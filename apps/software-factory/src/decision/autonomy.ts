import { flowDigest } from "../compositions/definition.js";
import { safeTraceId } from "../trace/model.js";
import type { AdrRecord, DecisionExecutionResult, RiskLevel } from "../types.js";

export interface AutonomyPolicy {
  enabled: boolean;
  /** ADR ID to the reviewed content digest. Revisions never follow a file update implicitly. */
  pins: Record<string, string>;
  agent?: { gateId: string; unitId: string; minConfidence?: number };
}

export interface AutonomyInput {
  factoryId: string;
  projectId: string;
  pipelineId?: string;
  roleId?: string;
  stage?: string;
  tags?: readonly string[];
  riskLevel: RiskLevel;
  boundary: "ordinary" | "development" | "merge" | "release" | "human_gate" | "permission_expansion" | "write_authorization";
  evidence: "passed" | "missing" | "failed" | "conflict";
  /** Host digest of the current run, node, policy and evidence. */
  evidenceDigest?: string;
  policy?: AutonomyPolicy;
  adrs?: readonly AdrRecord[];
  /** Trusted host output only. Never accept this envelope from an event or a work order. */
  agent?: { evidenceDigest: string; result: DecisionExecutionResult };
}

export interface AutonomyResult {
  evidenceDigest?: string;
  status: "allow" | "deny" | "wait" | "human" | "agent";
  reason: string;
  matchedAdrIds: string[];
}

export function autonomyAdrDigest(adr: AdrRecord): string {
  const { filePath: _, ...content } = adr;
  return flowDigest(content);
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function applies(adr: AdrRecord, input: AutonomyInput): boolean {
  if (adr.scope !== "global" && (!nonempty(adr.factoryId) || adr.factoryId !== input.factoryId)) return false;
  if (adr.scope === "project" && (!nonempty(adr.projectId) || adr.projectId !== input.projectId)) return false;
  if (adr.factoryId !== undefined && adr.factoryId !== input.factoryId) return false;
  if (adr.projectId !== undefined && adr.projectId !== input.projectId) return false;
  const limits = adr.appliesTo;
  if (limits === undefined) return true;
  if (!limits || typeof limits !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(limits))) return false;
  for (const [key, values] of Object.entries(limits)) {
    if (!Array.isArray(values) || !values.length || !values.every(nonempty)) return false;
    if (key === "tags") {
      if (!Array.isArray(input.tags) || !values.every(tag => input.tags!.includes(tag))) return false;
    } else {
      const fact = key === "pipelines" ? input.pipelineId : key === "roles" ? input.roleId : key === "stages" ? input.stage : undefined;
      if (!nonempty(fact) || !values.includes(fact)) return false;
    }
  }
  return true;
}

function semanticReview(
  input: AutonomyInput,
  policy: NonNullable<AutonomyPolicy["agent"]>,
  matchedAdrIds: string[],
): AutonomyResult {
  const human = (reason: string): AutonomyResult => ({ status: "human", reason, matchedAdrIds });
  if (!policy || typeof policy !== "object") return human("INVALID_AGENT_POLICY");
  const threshold = policy.minConfidence === undefined ? 0.8 : policy.minConfidence;
  if (!nonempty(policy.gateId) || !nonempty(policy.unitId) ||
      !Number.isFinite(threshold) || threshold < 0.5 || threshold > 1) return human("INVALID_AGENT_POLICY");
  if (typeof input.evidenceDigest !== "string" || !/^[0-9a-f]{64}$/.test(input.evidenceDigest)) return human("UNBOUND_EVIDENCE");
  if (!input.agent) return { status: "agent", reason: "SEMANTIC_REVIEW_REQUIRED", matchedAdrIds };
  const { evidenceDigest, result } = input.agent;
  if (evidenceDigest !== input.evidenceDigest || !result || result.gateId !== policy.gateId ||
      result.unitId !== policy.unitId) return human("AGENT_BINDING_MISMATCH");
  if (result.downstream !== "advisory" && result.downstream !== "verified_search") return human("PROTECTED_GATE");
  if (result.status !== "decided" || result.needsReview !== false || result.advice !== "proceed" ||
      !Number.isSafeInteger(result.callsUsed) || result.callsUsed <= 0 || result.batchResults !== undefined ||
      result.decision !== true || (result.combined !== undefined && result.combined !== true)) {
    return human("AGENT_REVIEW_REQUIRED");
  }
  if (typeof result.confidence !== "number" || !Number.isFinite(result.confidence) ||
      result.confidence < threshold || result.confidence > 1) return human("LOW_CONFIDENCE");
  // The engine keeps the configured unitId at the top level even when a fallback answered.
  if (!Array.isArray(result.results) || !result.results.some(r => r?.status === "ok" && r.unitId === policy.unitId)) {
    return human("AGENT_REVIEW_REQUIRED");
  }
  for (const answer of result.results) {
    if (answer?.status === "not_applicable") continue;
    if (answer?.status !== "ok" || answer.needsReview !== false ||
        (answer.unitId !== undefined && answer.unitId !== policy.unitId) ||
        (result.strategy === "direct" && answer.primitive === "yes_no" && answer.answer !== true) ||
        (answer.confidence !== undefined && !(Number.isFinite(answer.confidence) &&
          answer.confidence >= threshold && answer.confidence <= 1))) {
      return human("AGENT_REVIEW_REQUIRED");
    }
  }
  return { status: "allow", reason: "AGENT_CONFIRMED", matchedAdrIds };
}

/** Deterministic node disposition only. This function never issues an approval or performs an action. */
export function evaluateAutonomy(input: AutonomyInput): AutonomyResult {
  const matchedAdrIds: string[] = [];
  const result = (status: AutonomyResult["status"], reason: string): AutonomyResult => ({ status, reason, matchedAdrIds });
  if (input.riskLevel === "red") return result("deny", "RED_GATE");
  if (input.evidence === "failed") return result("deny", "EVIDENCE_FAILED");
  if (input.evidence === "missing") return result("wait", "EVIDENCE_MISSING");
  if (input.evidence !== "passed") return result("human", "EVIDENCE_CONFLICT");
  if (input.boundary !== "ordinary" || !["green", "yellow"].includes(input.riskLevel)) return result("human", "PROTECTED_GATE");
  const { policy } = input;
  if (policy === undefined && !input.agent) return result("allow", "EVIDENCE_PASSED");
  if (policy?.enabled !== true) return result("human", "AUTONOMY_DISABLED");
  if (!nonempty(input.factoryId) || !nonempty(input.projectId) || !policy.pins ||
      typeof policy.pins !== "object" || Array.isArray(policy.pins)) return result("human", "INVALID_POLICY");

  const rules = new Set<AdrRecord["autonomyRule"]>();
  let stale = false;
  let historical = false;
  for (const id of Object.keys(policy.pins).sort()) {
    const matches = Array.isArray(input.adrs) ? input.adrs.filter(adr => adr?.id === id) : [];
    const adr = matches[0];
    if (!adr || matches.length !== 1 || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/.test(id) || safeTraceId(id) !== id ||
        adr.status !== "active" || adr.supersededBy != null ||
        !["global", "factory", "project"].includes(adr.scope) || autonomyAdrDigest(adr) !== policy.pins[id]) {
      stale = true;
      continue;
    }
    if (!applies(adr, input)) continue;
    matchedAdrIds.push(id);
    rules.add(adr.autonomyRule);
    if (adr.autonomyRule === "auto_allow" && adr.source !== "manual_cli" && adr.source !== "manual_api") historical = true;
  }
  if (rules.has("auto_deny")) return result("deny", rules.size > 1 ? "ADR_DENIED_CONFLICT" : "ADR_DENIED");
  if (stale) return result("human", "ADR_VERSION_MISMATCH");
  if (!rules.size) return result("human", "NO_MATCHING_ADR");
  if (rules.size > 1) return result("human", "ADR_CONFLICT");
  if (!rules.has("auto_allow")) return result("human", "ADR_HUMAN_REQUIRED");
  if (historical) return result("human", "ADR_MANUAL_RULE_REQUIRED");
  if (policy.agent !== undefined) return semanticReview(input, policy.agent, matchedAdrIds);
  if (input.agent) return result("human", "UNREQUESTED_AGENT");
  return result("allow", "ADR_CONFIRMED");
}
