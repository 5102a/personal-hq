import { assertNoSecretLeak } from "../decision/protocols.js";
import type { DeterministicCheck, ExecutionNode, ProjectConfig } from "../types.js";

export type DeliveryKind = ExecutionNode["kind"] | "verification" | "action" | "live";

export interface DeliveryEvent {
  step: string;
  /** Optional original display label for a stable platform step id. */
  label?: string;
  /** Prerequisites explicitly recorded by the platform, if available. */
  requires?: string[];
  status: "passed" | "succeeded" | "approved" | "delivered" | "live" | "failed" | "rejected" | "rolled_back" | "skipped" | "unknown";
  environment?: string;
  version?: string;
  evidenceRef?: string;
  kind?: DeliveryKind;
}

export interface DeliveryTrace {
  requirementId: string;
  version?: string;
  /** Authoritative event order, earliest first. */
  events: DeliveryEvent[];
}

export interface DeliverySource {
  ref: string;
  type: "sop" | "repository" | "history" | "project";
  location: string;
  step?: string;
  kind?: DeliveryKind;
  environment?: string;
  check?: string;
  versioned?: boolean;
  /** Explicit order constraints on other source references. */
  after?: string[];
}

export interface NodeProposal {
  id: string;
  kind: DeliveryKind;
  requires: string[];
  sources: string[];
  environment?: string;
}

export interface MappedNode extends NodeProposal {
  binding: "local-check" | "project-policy" | "human" | "host-adapter" | "unresolved";
  checks: string[];
  versioned: boolean;
  executor: "human" | "project" | "platform" | "host";
  confirm: "human" | "evidence";
  observe: "approved" | "delivered" | "live" | "passed";
  onFailure: "hold";
}

export interface DeliveryTree {
  kind: "DeliveryTreeDraft";
  mapper: "offline" | "agent";
  referenceIds: string[];
  sources: DeliverySource[];
  nodes: MappedNode[];
  checks: DeterministicCheck[];
  gaps: string[];
  sourceDigest: string;
  digest: string;
}

export interface MappingInput {
  sources: Array<DeliverySource & { hint?: string }>;
  draft: NodeProposal[];
}

export interface OnboardOptions {
  repo: string;
  /** Explicit, locally exported Markdown SOP. Otherwise discover conventional repository guides. */
  sop?: string;
  requiredGates?: ProjectConfig["requiredGates"];
  history?: DeliveryTrace[];
  replay?: DeliveryTrace[];
  /** Trusted mapper. The independent replay records are never included. */
  agent?: (input: MappingInput) => Promise<{ nodes: NodeProposal[] }>;
}

export interface ReplayIssue {
  code: "missing" | "unexpected" | "order" | "duplicate" | "rolled_back" | "version" | "environment" | "unconfirmed" | "evidence" | "kind" | "dependencies";
  step: string;
  expected?: string;
}

export interface ReplayReport {
  status: "matched" | "mismatch" | "unverified";
  cases: Array<{ requirementId: string; matched: number; issues: ReplayIssue[] }>;
}

export const identifier = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
export const kinds: DeliveryKind[] = ["approval", "work_order", "resource", "delivery", "pipeline", "verification", "action", "live"];

export function validId(value: unknown): value is string {
  if (typeof value !== "string" || !identifier.test(value) || /^gh[pousr]_[a-zA-Z0-9]{15,}/.test(value)) return false;
  assertNoSecretLeak(value);
  return true;
}

export function validateTraces(traces: DeliveryTrace[]) {
  if (!Array.isArray(traces)) throw new Error("Expected an array of delivery traces");
  const ids = new Set<string>();
  const optional = (value: unknown) => value === undefined || validId(value);
  const statuses = ["passed", "succeeded", "approved", "delivered", "live", "failed", "rejected", "rolled_back", "skipped", "unknown"];
  for (const trace of traces) {
    if (!trace || !validId(trace.requirementId) || !optional(trace.version) || ids.has(trace.requirementId) ||
        !Array.isArray(trace.events) || !trace.events.length) throw new Error("Invalid or duplicate delivery trace");
    ids.add(trace.requirementId);
    for (const event of trace.events) {
      if (!event || !validId(event.step) || !statuses.includes(event.status) ||
          !optional(event.environment) || !optional(event.version) || !optional(event.evidenceRef) ||
          (event.label !== undefined && (typeof event.label !== "string" || event.label.length > 320)) ||
          (event.requires !== undefined && (!Array.isArray(event.requires) || !event.requires.every(validId) ||
            new Set(event.requires).size !== event.requires.length || event.requires.includes(event.step))) ||
          (event.kind !== undefined && !kinds.includes(event.kind))) throw new Error("Invalid delivery event");
    }
  }
  return ids;
}
