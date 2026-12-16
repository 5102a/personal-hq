import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "../engine/gate.js";
import { digest } from "../state/actions.js";
import { pendingBusinessTrace } from "../state/signals.js";
import type { RunReceipt, RunState } from "../types.js";
import type { TraceSummary } from "./api.js";
import { identifiers, legacyEvents, stopReason } from "./legacy.js";
import { safeTraceId, traceStatuses, type TraceEvent, type TraceStatus } from "./model.js";
import { projectTrace } from "./project.js";
import { readTrace, traceStamp } from "./store.js";

const INDEX_FILENAME = ".trace-index.json";
const INDEX_VERSION = 3;
const MAX_SEARCH_TEXT_LENGTH = 65536;

export interface TraceIndexFilter {
  factoryId?: string;
  projectId?: string;
  requirementId?: string;
  specId?: string;
  status?: string;
  q?: string;
  from?: string;
  to?: string;
  offset?: number;
  limit?: number;
}

export interface TraceIndexEntry {
  runId: string;
  stamp: string | undefined;
  factoryId: string;
  projectId?: string;
  requirementId?: string;
  specId: string;
  status: TraceStatus;
  startedAt: string;
  updatedAt: string;
  hasTimeout: boolean;
  summary: TraceSummary;
  indexedAt: string;
}

export interface TraceIndexQueryStats {
  hits: number;
  misses: number;
  unstable: number;
  pruned: number;
  total: number;
  diskWrites: number;
}

interface StoredIndexRecord {
  runId: string;
  stamp: string;
  summary: TraceSummary;
  searchText: string;
  hasTimeout: boolean;
  indexedAt: string;
}

interface PersistedIndexFile {
  version: number;
  updatedAt: string;
  entries: Record<string, StoredIndexRecord>;
}

function validId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value) &&
    !value.endsWith(".") &&
    safeTraceId(value) === value
  );
}

function normalizeIsoTime(value: unknown): string {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString()
    : "";
}

function validateFilter(filter: TraceIndexFilter): void {
  if (filter.factoryId !== undefined && !validId(filter.factoryId)) throw new Error("Invalid trace factory");
  if (filter.projectId !== undefined && !validId(filter.projectId)) throw new Error("Invalid trace project");
  if (filter.requirementId !== undefined && !validId(filter.requirementId)) throw new Error("Invalid trace requirement");
  if (filter.specId !== undefined && !validId(filter.specId)) throw new Error("Invalid trace spec");
  for (const n of [filter.offset, filter.limit]) {
    if (n !== undefined && (!Number.isSafeInteger(n) || n < 0)) throw new Error("Invalid trace cursor");
  }
  if (filter.limit === 0) throw new Error("Invalid trace limit");
  if (
    filter.status !== undefined &&
    ![...traceStatuses, "timeout", "gap"].includes(filter.status)
  ) {
    throw new Error("Invalid trace status");
  }
  if (filter.q !== undefined && typeof filter.q !== "string") throw new Error("Invalid trace query");
  for (const t of [filter.from, filter.to]) {
    if (t !== undefined && (typeof t !== "string" || !Number.isFinite(Date.parse(t)))) {
      throw new Error("Invalid trace date");
    }
  }
  if (filter.from && filter.to && Date.parse(filter.from) > Date.parse(filter.to)) {
    throw new Error("Invalid trace range");
  }
}

function currentReceiptMatches(runDir: string, state: RunState, root?: TraceEvent): boolean {
  if (!root || root.source !== "engine" || state.status === "running") return true;
  try {
    const file = path.join(runDir, "receipt.json");
    if (!fs.lstatSync(file).isFile()) return false;
    const receipt: RunReceipt = JSON.parse(fs.readFileSync(file, "utf8"));
    return (
      receipt.runId === state.runId &&
      receipt.specId === state.specId &&
      receipt.projectId === state.projectId &&
      receipt.factoryId === state.factoryId &&
      receipt.status === state.status &&
      Boolean(root.evidenceRefs?.includes("receipt:" + digest(receipt)))
    );
  } catch {
    return false;
  }
}

function buildSearchText(summary: TraceSummary, events: readonly TraceEvent[]): string {
  const names = new Set<string>();
  for (const e of events) {
    for (const value of [
      e.providerId, e.role, e.taskId, e.nodeId, e.model, e.stage, e.type, e.reason,
      e.tool, e.spanId, e.source, e.status, e.eventId, ...(e.evidenceRefs ?? []),
    ]) {
      if (value) names.add(value);
    }
  }
  return [
    ...Object.values(summary).filter((v): v is string => typeof v === "string"),
    ...names,
  ]
    .join("\n")
    .toLowerCase();
}

function buildRecordFromDisk(runDir: string, runId: string, stamp?: string): {
  record: StoredIndexRecord;
  cacheable: boolean;
} | null {
  const statePath = path.join(runDir, "state.json");
  try {
    if (!fs.lstatSync(runDir).isDirectory() || !fs.lstatSync(statePath).isFile()) return null;
    const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as RunState;
    if (
      state.runId !== runId ||
      typeof state.specId !== "string" ||
      (state.factoryId !== undefined && !validId(state.factoryId)) ||
      (state.projectId !== undefined && !validId(state.projectId))
    ) {
      return null;
    }

    const factoryId = state.factoryId
      ?? (typeof state.configPath === "string" && state.configPath
        ? path.basename(path.dirname(state.configPath))
        : "default");
    const journal = readTrace(runDir);
    const { traceId } = journal;
    const coverage = { ...journal.coverage };
    let events = journal.events;
    if (coverage.legacy && !events.length) {
      events = legacyEvents(runDir, state, traceId);
      coverage.lastSeq = events.length;
      coverage.complete = false;
    }

    const projection = projectTrace(events, coverage.lastSeq);
    const first = events.find(e => e.kind === "run" && e.spanId === "run");
    const queued = { overlap: 0 };
    const pending = pendingBusinessTrace(runDir, events, queued);
    if (pending) {
      coverage.pending += pending - queued.overlap;
      coverage.issues.push("business_pending");
      projection.delivery = projection.live = "unknown";
    }
    if (!currentReceiptMatches(runDir, state, events.findLast(e => e.kind === "run" && e.spanId === "run"))) {
      coverage.issues.push("receipt_mismatch");
      projection.local = projection.delivery = projection.live = "unknown";
      projection.status = "unknown";
    }

    const issues = new Set([...coverage.issues, ...projection.issues]);
    if (!coverage.legacy && coverage.lastSeq > 0 && (first?.seq !== 1 || first.type !== "run.created")) {
      issues.add("missing_start");
    }
    coverage.issues = [...issues];
    coverage.complete &&= !issues.size;

    const startedAt = normalizeIsoTime(state.startedAt);
    const summary: TraceSummary = {
      ...identifiers({ state, factoryId }),
      traceId,
      coverage,
      startedAt,
      updatedAt: projection.ts ?? startedAt,
      previousRunId: first?.relatedRunId,
      status: projection.status,
      local: projection.local,
      delivery: projection.delivery,
      live: projection.live,
      ...(projection.deliveryActivity && { deliveryActivity: projection.deliveryActivity }),
      ...(projection.status === "failed" && {
        stopReason: stopReason(state, events.findLast(e => e.kind === "run" && e.spanId === "run")),
      }),
    };

    const searchText = buildSearchText(summary, events);
    const hasTimeout = /timeout|budget_exceeded|deadline_exceeded/.test(summary.stopReason ?? "") || events.some(e => /timeout|timed_out/i.test(e.type + " " + (e.reason ?? "")));
    const cacheable =
      stamp !== undefined &&
      stamp === traceStamp(runDir) &&
      searchText.length <= MAX_SEARCH_TEXT_LENGTH;

    return {
      cacheable,
      record: {
        runId,
        stamp: stamp ?? "",
        summary,
        searchText,
        hasTimeout,
        indexedAt: new Date().toISOString(),
      },
    };
  } catch {
    return null;
  }
}

function toPublicEntry(record: StoredIndexRecord, stamp: string | undefined): TraceIndexEntry {
  return {
    runId: record.runId,
    stamp,
    factoryId: record.summary.factoryId,
    projectId: record.summary.projectId,
    requirementId: record.summary.requirementId,
    specId: record.summary.specId,
    status: record.summary.status,
    startedAt: record.summary.startedAt,
    updatedAt: record.summary.updatedAt,
    hasTimeout: record.hasTimeout,
    summary: structuredClone(record.summary),
    indexedAt: record.indexedAt,
  };
}

/**
 * Persistent search index persisted at `<runsDir>/.trace-index.json` via atomic write.
 * Keyed by `runId` + `traceStamp` so unchanged runs avoid re-parsing `events.jsonl`
 * while any mutation invalidates only the changed run entry.
 */
export class PersistentTraceIndex {
  private readonly caches = new Map<string, Map<string, StoredIndexRecord>>();
  private defaultRunsDir?: string;
  private lastStats: TraceIndexQueryStats = {
    hits: 0,
    misses: 0,
    unstable: 0,
    pruned: 0,
    total: 0,
    diskWrites: 0,
  };

  constructor(defaultRunsDir?: string) {
    if (defaultRunsDir) {
      this.defaultRunsDir = path.resolve(defaultRunsDir);
    }
  }

  getIndexPath(runsDir: string): string {
    return path.join(path.resolve(runsDir), INDEX_FILENAME);
  }

  getLastStats(): TraceIndexQueryStats {
    return { ...this.lastStats };
  }

  private loadIndexMap(resolvedRunsDir: string): Map<string, StoredIndexRecord> {
    const existing = this.caches.get(resolvedRunsDir);
    if (existing) return existing;

    const map = new Map<string, StoredIndexRecord>();
    const indexPath = this.getIndexPath(resolvedRunsDir);
    try {
      if (fs.existsSync(indexPath) && fs.lstatSync(indexPath).isFile()) {
        const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8")) as Partial<PersistedIndexFile>;
        if (parsed.version === INDEX_VERSION && parsed.entries && typeof parsed.entries === "object") {
          for (const [runId, row] of Object.entries(parsed.entries)) {
            if (
              validId(runId) &&
              row &&
              row.runId === runId &&
              typeof row.stamp === "string" &&
              row.stamp.length > 0 &&
              row.summary &&
              typeof row.searchText === "string"
            ) {
              map.set(runId, row);
            }
          }
        }
      }
    } catch {
      // Corrupt or unreadable index file is safely ignored and rebuilt on demand.
    }
    this.caches.set(resolvedRunsDir, map);
    return map;
  }

  private persistIndexMap(resolvedRunsDir: string, map: Map<string, StoredIndexRecord>): void {
    const entries: Record<string, StoredIndexRecord> = {};
    for (const [runId, row] of map.entries()) {
      entries[runId] = row;
    }
    const payload: PersistedIndexFile = {
      version: INDEX_VERSION,
      updatedAt: new Date().toISOString(),
      entries,
    };
    writeJsonAtomic(this.getIndexPath(resolvedRunsDir), payload);
  }

  private listDiskRunIds(resolvedRunsDir: string): string[] {
    if (!fs.existsSync(resolvedRunsDir)) return [];
    return fs
      .readdirSync(resolvedRunsDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && validId(entry.name))
      .map(entry => entry.name);
  }

  private syncAndFilter(
    runsDir: string,
    filter: TraceIndexFilter = {},
    forceRebuild = false,
  ): { entries: TraceIndexEntry[]; stats: TraceIndexQueryStats } {
    validateFilter(filter);
    const resolved = path.resolve(runsDir);
    this.defaultRunsDir = resolved;

    const map = forceRebuild ? new Map<string, StoredIndexRecord>() : this.loadIndexMap(resolved);
    if (forceRebuild) this.caches.set(resolved, map);

    const diskIds = this.listDiskRunIds(resolved);
    const diskIdSet = new Set(diskIds);
    let dirty = forceRebuild;
    let pruned = 0;

    for (const cachedId of [...map.keys()]) {
      if (!diskIdSet.has(cachedId)) {
        map.delete(cachedId);
        dirty = true;
        pruned++;
      }
    }

    let hits = 0;
    let misses = 0;
    let unstable = 0;
    const allRecords: Array<{ record: StoredIndexRecord; stamp: string | undefined }> = [];

    for (const runId of diskIds) {
      const runDir = path.join(resolved, runId);
      const stamp = traceStamp(runDir);
      const cached = map.get(runId);

      if (!forceRebuild && stamp !== undefined && cached && cached.stamp === stamp) {
        hits++;
        allRecords.push({ record: cached, stamp });
        continue;
      }

      if (stamp === undefined) unstable++;
      else misses++;

      const built = buildRecordFromDisk(runDir, runId, stamp);
      if (!built) {
        if (map.delete(runId)) dirty = true;
        continue;
      }

      if (built.cacheable) {
        map.set(runId, built.record);
        dirty = true;
      } else if (map.delete(runId)) {
        dirty = true;
      }
      allRecords.push({ record: built.record, stamp });
    }

    let diskWrites = 0;
    if (dirty && fs.existsSync(resolved)) {
      this.persistIndexMap(resolved, map);
      diskWrites = 1;
    }

    const term = filter.q?.trim().toLowerCase();
    const fromMs = filter.from ? Date.parse(filter.from) : undefined;
    const toMs = filter.to ? Date.parse(filter.to) : undefined;

    const matched: TraceIndexEntry[] = [];
    for (const { record, stamp } of allRecords) {
      const { summary } = record;
      if (filter.factoryId !== undefined && summary.factoryId !== filter.factoryId) continue;
      if (filter.projectId !== undefined && summary.projectId !== filter.projectId) continue;
      if (filter.requirementId !== undefined && summary.requirementId !== filter.requirementId) continue;
      if (filter.specId !== undefined && summary.specId !== filter.specId) continue;

      if (filter.status === "gap") {
        if (summary.coverage.complete) continue;
      } else if (filter.status === "timeout") {
        if (!record.hasTimeout) continue;
      } else if (filter.status !== undefined && summary.status !== filter.status) {
        continue;
      }

      const startMs = Date.parse(summary.startedAt);
      if (fromMs !== undefined && !(startMs >= fromMs)) continue;
      if (toMs !== undefined && !(startMs <= toMs)) continue;
      if (term && !record.searchText.includes(term)) continue;

      matched.push(toPublicEntry(record, stamp));
    }

    matched.sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.runId.localeCompare(b.runId));
    const offset = filter.offset ?? 0;
    const sliced = matched.slice(offset, filter.limit === undefined ? undefined : offset + filter.limit);

    const stats: TraceIndexQueryStats = {
      hits,
      misses,
      unstable,
      pruned,
      total: diskIds.length,
      diskWrites,
    };
    this.lastStats = stats;
    return { entries: sliced, stats };
  }

  query(runsDir: string, filter: TraceIndexFilter = {}): TraceIndexEntry[] {
    return this.syncAndFilter(runsDir, filter, false).entries;
  }

  queryWithStats(
    runsDir: string,
    filter: TraceIndexFilter = {},
  ): { entries: TraceIndexEntry[]; stats: TraceIndexQueryStats } {
    return this.syncAndFilter(runsDir, filter, false);
  }

  invalidate(runId: string): boolean;
  invalidate(runsDir: string, runId: string): boolean;
  invalidate(runIdOrRunsDir: string, maybeRunId?: string): boolean {
    const runsDir = maybeRunId !== undefined ? runIdOrRunsDir : this.defaultRunsDir;
    const runId = maybeRunId !== undefined ? maybeRunId : runIdOrRunsDir;
    if (!runsDir) {
      throw new Error("runsDir is required to invalidate when no default runsDir is set");
    }
    const resolved = path.resolve(runsDir);
    const map = this.loadIndexMap(resolved);
    const removed = map.delete(runId);
    if (removed && fs.existsSync(resolved)) {
      this.persistIndexMap(resolved, map);
    }
    return removed;
  }

  rebuild(runsDir?: string, filter: TraceIndexFilter = {}): TraceIndexEntry[] {
    const target = runsDir ?? this.defaultRunsDir;
    if (!target) {
      throw new Error("runsDir is required to rebuild when no default runsDir is set");
    }
    return this.syncAndFilter(target, filter, true).entries;
  }
}
