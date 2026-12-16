import { pendingBusinessTrace, recoverBusinessTrace } from "../state/signals.js";
import { identifiers, legacyEvents, stopReason } from "./legacy.js";
import fs from "node:fs";
import path from "node:path";
import { loadFactoryConfig } from "../config/loader.js";
import type { SoftwareFactoryKernel } from "../kernel/kernel.js";
import { resolveRunsDirForConfig } from "../kernel/session-store.js";
import { digest } from "../state/actions.js";
import type { RunReceipt, RunState } from "../types.js";
import type { GitExecContext } from "../workspace/git-worktree.js";
import {
  analyzeCriticalPath,
  compareRuns,
  diagnoseTrace,
  summarizeCostAndCoverage,
  type CostAndCoverageSummary,
  type CriticalPathAnalysis,
  type RunComparison,
  type TraceDiagnosis,
} from "./analytics.js";
import { PersistentTraceIndex } from "./index-store.js";
import { traceStatuses, type TraceCoverage, type TraceEvent, type TraceInput, type TraceStatus } from "./model.js";
import { projectTrace, type TraceProjection } from "./project.js";
import { prepareSandboxReplay, type SandboxReplayHandle } from "./sandbox.js";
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
  stopReason?: string;
  deliveryActivity?: TraceProjection["deliveryActivity"];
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
    ...(projection.deliveryActivity && { deliveryActivity: projection.deliveryActivity }),
    ...(query.atSeq === undefined && projection.status === "failed" && {
      stopReason: stopReason(run.state, events.findLast(e => e.kind === "run" && e.spanId === "run")),
    }),
  };
  if (query.afterSeq !== undefined) events = events.filter(e => e.seq > query.afterSeq!);
  return { summary, projection, events: events.slice(0, query.limit), coverage };
}

export interface TraceCostCoverageFilter {
  factoryId?: string;
  projectId?: string;
  requirementId?: string;
  q?: string;
  status?: string;
  from?: string;
  to?: string;
  limit?: number;
}

export interface TraceSandboxReplayOptions {
  authorized: boolean;
  projectId?: string;
  targetRepo?: string;
  baseSha?: string;
  tempRootDir?: string;
  gitContext?: GitExecContext;
}

function runIds(root: Directory) {
  if (!fs.existsSync(root.runsDir)) return [];
  return fs.readdirSync(root.runsDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && validId(entry.name)).map(entry => entry.name);
}

function reader<T extends Query>(directory: (query: T) => Directory) {
  // Persisted index keyed by runId + traceStamp; unstable journals bypass cache writes and liveness is always live.
  const persistentIndex = new PersistentTraceIndex();
  function list(query: T): TraceSummary[] {
    validate(query);
    const root = directory(query);
    const entries = persistentIndex.query(root.runsDir, {
      projectId: query.projectId,
      q: query.q,
      status: query.status,
      from: query.from,
      to: query.to,
    });
    const result: TraceSummary[] = [];
    for (const entry of entries) {
      const run = resolveRun(root, entry.runId, query.projectId);
      if (!run) continue;
      const summary = run.state.factoryId
        ? entry.summary
        : { ...entry.summary, factoryId: run.factoryId };
      const owner = liveness(run, summary.status);
      result.push(owner ? { ...summary, liveness: owner, coverage: { ...summary.coverage, liveness: owner } } : summary);
    }
    result.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.runId.localeCompare(b.runId));
    const offset = query.offset ?? 0;
    return structuredClone(result.slice(offset, query.limit === undefined ? undefined : offset + query.limit));
  }
  const get = (runId: string, query: T) => detail(boundRun(directory(query), runId, query), query);
  const compare = (runIdA: string, runIdB: string, scope: T): RunComparison => {
    const scopeQuery = { factoryId: scope.factoryId, projectId: scope.projectId } as T;
    return compareRuns(get(runIdA, scopeQuery), get(runIdB, scopeQuery));
  };
  const criticalPath = (
    runIdOrIds: string | readonly string[],
    scope: T & { topN?: number },
  ): CriticalPathAnalysis => {
    if (scope.topN !== undefined && (!Number.isSafeInteger(scope.topN) || scope.topN < 1)) {
      throw new Error("Invalid trace topN");
    }
    const scopeQuery = { factoryId: scope.factoryId, projectId: scope.projectId } as T;
    validate(scopeQuery);
    directory(scopeQuery);
    const details = Array.isArray(runIdOrIds)
      ? runIdOrIds.map(id => get(id, scopeQuery))
      : [get(runIdOrIds as string, scopeQuery)];
    return analyzeCriticalPath(details, { topN: scope.topN });
  };
  const diagnose = (runId: string, scope: T): TraceDiagnosis => {
    const scopeQuery = { factoryId: scope.factoryId, projectId: scope.projectId } as T;
    return diagnoseTrace(get(runId, scopeQuery));
  };
  const sandboxReplay = async (
    runId: string,
    opts: T & TraceSandboxReplayOptions,
  ): Promise<SandboxReplayHandle> => {
    if (opts?.authorized !== true) {
      throw new Error(
        "Unauthorized sandbox replay: explicit { authorized: true } is required; default replay is read-only.",
      );
    }
    const scopeQuery = { factoryId: opts.factoryId, projectId: opts.projectId } as T;
    const run = boundRun(directory(scopeQuery), runId, scopeQuery);
    return prepareSandboxReplay({
      runDir: run.dir,
      authorized: opts.authorized,
      targetRepo: opts.targetRepo,
      baseSha: opts.baseSha,
      tempRootDir: opts.tempRootDir,
      gitContext: opts.gitContext,
    });
  };
  return { list, get, replay: get, compare, criticalPath, diagnose, sandboxReplay, index: persistentIndex };
}

export function configuredTraces(configPath: string) {
  const file = path.resolve(configPath);
  const runsDir = resolveRunsDirForConfig(loadFactoryConfig(file), file);
  const base = reader<Query>(query => ({ configPath: file, runsDir, factoryId: query.factoryId }));
  return {
    ...base,
    costCoverage(filter: Omit<TraceCostCoverageFilter, "factoryId"> & { factoryId?: string } = {}): CostAndCoverageSummary {
      if (filter.requirementId !== undefined && !validId(filter.requirementId)) {
        throw new Error("Invalid trace requirement");
      }
      const listQuery: Query = {
        ...(filter.factoryId !== undefined ? { factoryId: filter.factoryId } : {}),
        ...(filter.projectId !== undefined ? { projectId: filter.projectId } : {}),
        ...(filter.q !== undefined ? { q: filter.q } : {}),
        ...(filter.status !== undefined ? { status: filter.status } : {}),
        ...(filter.from !== undefined ? { from: filter.from } : {}),
        ...(filter.to !== undefined ? { to: filter.to } : {}),
      };
      let summaries = base.list(listQuery);
      if (filter.requirementId !== undefined) {
        summaries = summaries.filter(s => s.requirementId === filter.requirementId);
      }
      if (filter.limit !== undefined) {
        if (!Number.isSafeInteger(filter.limit) || filter.limit < 1) throw new Error("Invalid trace limit");
        summaries = summaries.slice(0, filter.limit);
      }
      const details = summaries.map(s =>
        base.get(s.runId, { factoryId: filter.factoryId, projectId: s.projectId }),
      );
      return summarizeCostAndCoverage(details);
    },
  };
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
  const base = reader<TraceQuery>(directory);
  const recovered = new Map<string, string>();
  let cursor = 0;
  return {
    ...base,
    costCoverage(filter: TraceCostCoverageFilter = {}): CostAndCoverageSummary {
      if (filter.projectId !== undefined && !validId(filter.projectId)) throw new Error("Invalid trace project");
      if (filter.requirementId !== undefined && !validId(filter.requirementId)) throw new Error("Invalid trace requirement");
      if (filter.limit !== undefined && (!Number.isSafeInteger(filter.limit) || filter.limit < 1)) {
        throw new Error("Invalid trace limit");
      }
      const collectFactory = (factoryId: string): TraceDetail[] => {
        let summaries = base.list({
          factoryId,
          ...(filter.projectId !== undefined ? { projectId: filter.projectId } : {}),
          ...(filter.q !== undefined ? { q: filter.q } : {}),
          ...(filter.status !== undefined ? { status: filter.status } : {}),
          ...(filter.from !== undefined ? { from: filter.from } : {}),
          ...(filter.to !== undefined ? { to: filter.to } : {}),
        });
        if (filter.requirementId !== undefined) {
          summaries = summaries.filter(s => s.requirementId === filter.requirementId);
        }
        return summaries.map(s => base.get(s.runId, { factoryId, projectId: s.projectId }));
      };

      let details: TraceDetail[] = [];
      if (filter.factoryId !== undefined) {
        directory({ factoryId: filter.factoryId });
        details = collectFactory(filter.factoryId);
      } else if (fs.existsSync(kernel.registry.registryPath)) {
        for (const entry of kernel.registry.listEntries()) {
          if (entry.enabled === false) continue;
          try {
            details.push(...collectFactory(entry.id));
          } catch {
            // Skip invalid/unreadable factory configs during global aggregation
          }
        }
        details.sort((a, b) =>
          b.summary.startedAt.localeCompare(a.summary.startedAt) ||
          a.summary.runId.localeCompare(b.summary.runId),
        );
      }
      if (filter.limit !== undefined) {
        details = details.slice(0, filter.limit);
      }
      return summarizeCostAndCoverage(details);
    },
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
