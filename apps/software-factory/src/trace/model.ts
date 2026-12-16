import { digest } from "../state/actions.js";

/** Metadata only. Publishers must never submit raw payloads, messages or paths. */
export const traceKinds = [
  "run", "stage", "dispatch", "agent", "tool", "check", "gate",
  "approval", "wait", "signal", "decision", "observation", "intervention", "artifact",
] as const;
export type TraceKind = typeof traceKinds[number];

export const traceStatuses = [
  "queued", "running", "waiting", "passed", "failed", "cancelled", "skipped",
  "unknown", "blocked", "rejected", "confirmed", "rolled_back", "review", "stale",
] as const;
export type TraceStatus = typeof traceStatuses[number];

export interface TraceInput {
  type: string;
  kind: TraceKind;
  spanId: string;
  status: TraceStatus;
  parentSpanId?: string;
  links?: string[];
  previousSpanId?: string;
  source?: string;
  sourceEventId?: string;
  occurredAt?: string;
  nodeId?: string;
  stage?: string;
  role?: string;
  attempt?: number;
  providerId?: string;
  model?: string;
  tool?: string;
  taskId?: string;
  reason?: string;
  evidenceRefs?: string[];
  durationMs?: number;
  waitingMs?: number;
  costUsd?: number;
  inputDigest?: string;
  outputDigest?: string;
  revision?: number;
  progressRevision?: number;
  local?: string;
  delivery?: string;
  live?: string;
  relatedRunId?: string;
  tokensIn?: number;
  tokensOut?: number;
  bytes?: number;
  peakProcesses?: number;
  processExited?: boolean;
}

export interface TraceEvent extends TraceInput {
  seq: number;
  eventId: string;
  traceId: string;
  runId: string;
  ts: string;
  occurredAt: string;
  source: string;
  factoryId?: string;
  projectId?: string;
  requirementId?: string;
  specId?: string;
  workflowVersion?: string;
  pipelineId?: string;
}

export interface TraceCoverage {
  legacy: boolean;
  gaps: Array<{ from: number; to: number }>;
  issues: string[];
  pending: number;
  lastSeq: number;
  /** Journal continuity only. Providers need not report every internal operation. */
  complete: boolean;
}

export interface TraceJournal {
  traceId: string;
  events: TraceEvent[];
  coverage: TraceCoverage;
}

const token = /^[\p{L}\p{N}_.:-]{1,256}$/u;
const credential = /(?:\bsk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA[0-9A-Z]{16}|eyJ[\w-]+\.|bearer[.:_-]|(?:api[_-]?key|password|secret|token|authorization)[:._-])/i;

/** Structured identifiers only. Opaque fallback preserves correlation without persisting free text. */
export function safeTraceId(value: string): string {
  if (typeof value !== "string") throw new Error("Invalid trace identifier");
  return token.test(value) && !value.includes("..") && !credential.test(value)
    ? value : "sha256:" + digest(value);
}
