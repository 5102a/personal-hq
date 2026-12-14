import { pendingBusinessTrace, recoverBusinessTrace } from "../state/signals.js";
import { identifiers, legacyEvents } from "./legacy.js";
import fs from "node:fs";
import path from "node:path";
import { loadFactoryConfig } from "../config/loader.js";
import type { SoftwareFactoryKernel } from "../kernel/kernel.js";
import { resolveRunsDirForConfig } from "../kernel/session-store.js";
import { digest } from "../state/actions.js";
import type { RunReceipt, RunState } from "../types.js";
import { traceStatuses, type TraceCoverage, type TraceEvent, type TraceInput, type TraceStatus } from "./model.js";
import { projectTrace, type TraceProjection } from "./project.js";
import { readTrace, recordTrace, recoverTrace, safeTraceId, traceStamp } from "./store.js";

type Liveness = "owner_present" | "unconfirmed";
type ObservedCoverage = TraceCoverage & { liveness?: Liveness };

/** PID is diagnostic only. A present process never authorizes replay or implies its task is healthy. */
function liveness(run: Run, status: TraceStatus): Liveness | undefined {
  if (status !== "running" && run.state.status !== "running") return undefined;
  try {
    const file = path.join(run.dir, "trace-owner.json");
    if (fs.lstatSync(file).isFile()) {
      const { pid, nonce } = JSON.parse(fs.readFileSync(file, "utf8"));
      if (Number.isSafeInteger(pid) && pid > 0 && typeof nonce === "string" &&
          /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(nonce)) {
        process.kill(pid, 0);
        return "owner_present";
      }
    }
  } catch { /* Missing, inaccessible, malformed or dead owner. */ }
  return "unconfirmed";
}

function recover(dir: string): boolean {
  try {
    if (!recoverTrace(dir)) return false;
    recoverBusinessTrace(dir);
    return true;
  } catch {
    return false;
  }
}

export interface TraceScope { factoryId: string; projectId?: string }
export interface TraceQuery extends TraceScope {
  afterSeq?: number;
  atSeq?: number;
  offset?: number;
  limit?: number;
  q?: string;
  status?: string;
  from?: string;
  to?: string;
}

export interface TraceSummary extends TraceScope {
  runId: string;
  traceId: string;
  specId: string;
  requirementId?: string;
  pipelineId?: string;
  workflowVersion?: string;
  previousRunId?: string;
  startedAt: string;
  updatedAt: string;
  status: TraceStatus;
  local: string;
  delivery: string;
  live: string;
  coverage: ObservedCoverage;
  liveness?: Liveness;
}

export interface TraceDetail {
  summary: TraceSummary;
  coverage: ObservedCoverage;
  events: TraceEvent[];
  projection: TraceProjection;
}

export type HostToolSpan = Required<Pick<TraceInput, "spanId" | "parentSpanId" | "sourceEventId" | "tool">> &
  Pick<TraceInput, "occurredAt" | "durationMs" | "inputDigest" | "outputDigest" | "costUsd" |
    "tokensIn" | "tokensOut" | "bytes" | "evidenceRefs"> & {
    status: "running" | "passed" | "failed" | "cancelled" | "unknown";
  };

type Query = Omit<TraceQuery, "factoryId"> & { factoryId?: string };
interface Directory {
  configPath: string;
  runsDir: string;
  factoryId?: string;
}
interface Run { dir: string; state: RunState; factoryId: string }

function validId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value) && !value.endsWith(".") && safeTraceId(value) === value;
}

function validate(query: Query): void {
  if (query.projectId !== undefined && !validId(query.projectId)) throw new Error("Invalid trace project");
  for (const n of [query.afterSeq, query.atSeq, query.offset, query.limit]) {
    if (n !== undefined && (!Number.isSafeInteger(n) || n < 0)) throw new Error("Invalid trace cursor");
  }
  if (query.limit === 0) throw new Error("Invalid trace limit");
  if (query.status !== undefined && ![...traceStatuses, "timeout", "gap"].includes(query.status)) {
    throw new Error("Invalid trace status");
  }
  if (query.q !== undefined && typeof query.q !== "string") throw new Error("Invalid trace query");
  for (const t of [query.from, query.to]) {
    if (t !== undefined && (typeof t !== "string" || !Number.isFinite(Date.parse(t)))) throw new Error("Invalid trace date");
  }
  if (query.from && query.to && Date.parse(query.from) > Date.parse(query.to)) throw new Error("Invalid trace range");
}

function resolveRun(root: Directory, runId: string, projectId?: string): Run | undefined {
  if (!validId(runId)) throw new Error("Invalid trace run id");
  const dir = path.join(root.runsDir, runId);
  const file = path.join(dir, "state.json");
  try {
    if (!fs.lstatSync(dir).isDirectory() || !fs.lstatSync(file).isFile()) return;
    const state: RunState = JSON.parse(fs.readFileSync(file, "utf8"));
    if (state.runId !== runId || state.configPath !== root.configPath || typeof state.specId !== "string" ||
        (state.factoryId !== undefined && !validId(state.factoryId)) ||
        (state.projectId !== undefined && !validId(state.projectId)) ||
        (root.factoryId !== undefined && state.factoryId !== undefined && state.factoryId !== root.factoryId) ||
        (projectId !== undefined && projectId !== state.projectId)) return;
    return { dir, state, factoryId: state.factoryId ?? root.factoryId ?? path.basename(path.dirname(root.configPath)) };
  } catch {
    return;
  }
}

function boundRun(root: Directory, runId: string, query: Query, write = false): Run {
  validate(query);
  const run = resolveRun(root, runId, query.projectId);
  if (!run || (write && (run.state.projectId !== query.projectId || run.state.factoryId !== query.factoryId))) {
    throw new Error("Trace not found in scope");
  }
  return run;
}

function time(value: string): string {
  return Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : "";
}

function currentReceiptMatches(run: Run, root?: TraceEvent): boolean {
  if (!root || root.source !== "engine" || run.state.status === "running") return true;
  try {
    const file = path.join(run.dir, "receipt.json");
    if (!fs.lstatSync(file).isFile()) return false;
    const receipt: RunReceipt = JSON.parse(fs.readFileSync(file, "utf8"));
    return receipt.runId === run.state.runId && receipt.specId === run.state.specId &&
      receipt.projectId === run.state.projectId && receipt.factoryId === run.state.factoryId &&
      receipt.status === run.state.status && !!root.evidenceRefs?.includes("receipt:" + digest(receipt));
  } catch {
    return false;
  }
}

function detail(run: Run, query: Query): TraceDetail {
  const journal = readTrace(run.dir);
  const { traceId } = journal;
  const coverage: ObservedCoverage = journal.coverage;
  let events = journal.events;
  if (coverage.legacy && !events.length) {
    events = legacyEvents(run.dir, run.state, traceId);
    coverage.lastSeq = events.length;
    coverage.complete = false;
  }
  const end = Math.min(query.atSeq ?? coverage.lastSeq, coverage.lastSeq);
  if (query.atSeq !== undefined) {
    events = events.filter(e => e.seq <= end);
    coverage.lastSeq = end;
    coverage.gaps = coverage.gaps.filter(g => g.from <= end).map(g => ({ from: g.from, to: Math.min(end, g.to) }));
    // Pending items and present-day health aren't evidence about a historical prefix.
    coverage.pending = 0;
    coverage.issues = coverage.legacy ? ["legacy"] : [];
    coverage.complete = !coverage.legacy && !coverage.gaps.length && end > 0;
  }
  const projection = projectTrace(events, end);
  const first = events.find(e => e.kind === "run" && e.spanId === "run");
  if (query.atSeq === undefined) {
    const queued = { overlap: 0 };
    const pending = pendingBusinessTrace(run.dir, events, queued);
    if (pending) {
      coverage.pending += pending - queued.overlap;
      coverage.issues.push("business_pending");
      projection.delivery = projection.live = "unknown";
    }
    if (!currentReceiptMatches(run, events.findLast(e => e.kind === "run" && e.spanId === "run"))) {
      coverage.issues.push("receipt_mismatch");
      projection.local = projection.delivery = projection.live = "unknown";
      projection.status = "unknown";
    }
    const owner = liveness(run, projection.status);
    if (owner) coverage.liveness = owner;
  }
  const issues = new Set([...coverage.issues, ...projection.issues]);
  if (!coverage.legacy && end && (first?.seq !== 1 || first.type !== "run.created")) issues.add("missing_start");
  coverage.issues = [...issues];
  coverage.complete &&= !issues.size;
  const startedAt = time(run.state.startedAt);
  const summary: TraceSummary = {
    ...identifiers(run), traceId, coverage, ...(coverage.liveness && { liveness: coverage.liveness }), startedAt, updatedAt: projection.ts ?? startedAt,
    previousRunId: first?.relatedRunId, status: projection.status, local: projection.local,
    delivery: projection.delivery, live: projection.live,
  };
  if (query.afterSeq !== undefined) events = events.filter(e => e.seq > query.afterSeq!);
  return { summary, projection, events: events.slice(0, query.limit), coverage };
}

function indexRun(run: Run, stamp?: string) {
  const { summary, events } = detail(run, {});
  const names = new Set<string>();
  let timeout = false;
  for (const e of events) {
    for (const value of [e.providerId, e.role, e.taskId, e.nodeId, e.model, e.stage, e.type, e.reason,
      e.tool, e.spanId, e.source, e.status, e.eventId, ...(e.evidenceRefs ?? [])]) {
      if (value) names.add(value);
    }
    if (/timeout|timed_out/i.test(e.type + " " + e.reason)) timeout = true;
  }
  const text = [...Object.values(summary).filter(v => typeof v === "string"), ...names].join("\n").toLowerCase();
  return { stamp, summary, text, timeout };
}

function runIds(root: Directory) {
  if (!fs.existsSync(root.runsDir)) return [];
  return fs.readdirSync(root.runsDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && validId(entry.name)).map(entry => entry.name);
}

function reader<T extends Query>(directory: (query: T) => Directory) {
  // Only reusable, sanitized summaries are cached. Never cache a partial write or an unstable journal.
  const index = new Map<string, ReturnType<typeof indexRun>>();
  function list(query: T): TraceSummary[] {
    validate(query);
    const root = directory(query);
    const result: TraceSummary[] = [];
    const term = query.q?.trim().toLowerCase();
    for (const runId of runIds(root)) {
      const run = resolveRun(root, runId, query.projectId);
      if (!run) continue;
      const start = Date.parse(run.state.startedAt);
      if ((query.from && !(start >= Date.parse(query.from))) || (query.to && !(start <= Date.parse(query.to)))) continue;
      const key = JSON.stringify([run.dir, run.factoryId, run.state.projectId, root.configPath]);
      const stamp = traceStamp(run.dir);
      let row = index.get(key);
      if (!row || stamp === undefined || row.stamp !== stamp) {
        index.delete(key);
        row = indexRun(run, stamp);
        if (stamp !== undefined && stamp === traceStamp(run.dir) && row.text.length <= 65536) {
          if (index.size >= 256) index.delete(index.keys().next().value!);
          index.set(key, row);
        }
      }
      const { summary } = row;
      if (query.status === "gap" ? summary.coverage.complete :
          query.status === "timeout" ? !row.timeout : query.status && query.status !== summary.status) continue;
      if (!term || row.text.includes(term)) {
        const owner = liveness(run, summary.status);
        result.push(owner ? { ...summary, liveness: owner, coverage: { ...summary.coverage, liveness: owner } } : summary);
      }
    }
    result.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.runId.localeCompare(b.runId));
    const offset = query.offset ?? 0;
    return structuredClone(result.slice(offset, query.limit === undefined ? undefined : offset + query.limit));
  }
  const get = (runId: string, query: T) => detail(boundRun(directory(query), runId, query), query);
  return { list, get, replay: get };
}

export function configuredTraces(configPath: string) {
  const file = path.resolve(configPath);
  const runsDir = resolveRunsDirForConfig(loadFactoryConfig(file), file);
  return reader<Query>(query => ({ configPath: file, runsDir, factoryId: query.factoryId }));
}

const toolFields = new Set([
  "spanId", "parentSpanId", "sourceEventId", "tool", "status", "occurredAt", "durationMs", "inputDigest",
  "outputDigest", "costUsd", "tokensIn", "tokensOut", "bytes", "evidenceRefs",
]);

export function createTraceApi(kernel: SoftwareFactoryKernel) {
  function directory({ factoryId }: TraceScope): Directory {
    if (!validId(factoryId)) throw new Error("Missing or invalid trace factory");
    if (!fs.existsSync(kernel.registry.registryPath)) throw new Error("Trace factory not found");
    const entry = kernel.registry.getEntry(factoryId);
    if (!entry) throw new Error("Trace factory not found");
    const config = loadFactoryConfig(entry.configPath, { homeDir: kernel.homeDir });
    return {
      factoryId, configPath: path.resolve(entry.configPath),
      runsDir: resolveRunsDirForConfig(config, entry.configPath, entry.runsDir),
    };
  }
  const recovered = new Map<string, string>();
  let cursor = 0;
  return {
    ...reader<TraceQuery>(directory),
    stamp(runId: string, scope: TraceScope): string | undefined {
      const run = boundRun(directory(scope), runId, scope);
      const stamp = traceStamp(run.dir);
      return stamp && [stamp, liveness(run, "running")].join(":");
    },
    recordTool(runId: string, scope: TraceScope, input: HostToolSpan): TraceEvent {
      const { dir } = boundRun(directory(scope), runId, scope, true);
      const tool = structuredClone(input);
      if (Object.keys(tool).some(k => !toolFields.has(k)) ||
          !["running", "passed", "failed", "cancelled", "unknown"].includes(tool.status) ||
          ![tool.spanId, tool.parentSpanId, tool.sourceEventId, tool.tool].every(
            v => typeof v === "string" && v && safeTraceId(v) === v)) throw new Error("Invalid tool span");
      const spanId = "tool:host:" + tool.spanId;
      const { events } = readTrace(dir);
      if (!events.some(e => e.spanId === tool.parentSpanId && (e.kind === "agent" || e.kind === "dispatch")) ||
          events.some(e => e.spanId === spanId && (e.source !== "host" || e.tool !== tool.tool ||
            e.parentSpanId !== tool.parentSpanId))) throw new Error("Invalid tool parent or span");
      return recordTrace(dir, { ...tool, spanId, kind: "tool", source: "host", type: "tool." + tool.status });
    },
    recover(runId: string, scope: TraceScope) {
      const run = boundRun(directory(scope), runId, scope);
      if (scope.projectId !== run.state.projectId) throw new Error("Trace not found in scope");
      if (!recover(run.dir)) throw new Error("Trace recovery incomplete");
    },
    recoverPending(limit = Infinity) {
      if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error("Invalid recovery limit");
      let failed = 0;
      if (!fs.existsSync(kernel.registry.registryPath)) return { failed };
      const candidates: Array<{ root: Directory; runId: string }> = [];
      for (const entry of kernel.registry.listEntries()) {
        try {
          const root = directory({ factoryId: entry.id });
          for (const runId of runIds(root)) candidates.push({ root, runId });
        } catch { failed++; }
      }
      const total = candidates.length;
      for (let n = 0; n < Math.min(total, limit); n++) {
        const { root, runId } = candidates[(cursor + n) % total]!;
        const run = resolveRun(root, runId);
        if (!run) continue;
        const stamp = traceStamp(run.dir);
        if (stamp && stamp === recovered.get(run.dir)) continue;
        recovered.delete(run.dir);
        if (!recover(run.dir)) failed++;
        else if (stamp && stamp === traceStamp(run.dir)) {
          if (recovered.size >= 2048) recovered.delete(recovered.keys().next().value!);
          recovered.set(run.dir, stamp);
        }
      }
      cursor = total ? (cursor + Math.min(total, limit)) % total : 0;
      return { failed };
    },
  };
}
