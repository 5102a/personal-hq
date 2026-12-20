/**
 * Bench-only synthetic data for M2-05 (`bench:render`).
 *
 * This module is the ONLY fixture injection point used by the render bench.
 * It builds an in-memory `ViewSources` implementation from the frozen
 * `S-Standard` parameters (seed `20261219`) and never mutates, wraps or
 * re-exports the production `DEFAULT_VIEW_SOURCES`, which must stay
 * `available: false` for every source (asserted by the bench tests).
 *
 * Determinism: the PRNG is mulberry32 with the same arithmetic as
 * `scripts/generate-dataset.mjs`, so the same seed always yields the same
 * rows and the same digest.
 */
import { createHash } from "node:crypto";

import type { PaProjectsDto } from "../../src/ipc";
import type { ScopeSelector } from "../../src/store/queryKeys";
import type { ViewSources } from "../../src/views/data/sources";
import type {
  BotSummary,
  LogLine,
  LogSnapshot,
  PipelineSummary,
  SessionDetail,
  SessionSummary,
  TraceEvent,
  TraceSnapshot,
} from "../../src/views/data/types";

/** Frozen `S-Standard` parameters; mirrored by `scripts/bench-suite.mjs`. */
export const BENCH_S_STANDARD = Object.freeze({
  name: "S-Standard",
  seed: 20261219,
  bots: 12,
  projects: 50,
  workOrders: 500,
  traceEvents: 10000,
  logLines: 50000,
});

const BASE_TIME_MS = Date.UTC(2026, 0, 1, 0, 0, 0, 0);
const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
const TRACE_EVENT_NAMES = [
  "run_started",
  "stage_entered",
  "tool_call",
  "run_event",
  "stage_completed",
] as const;
const SESSION_STATUS = ["running", "succeeded", "failed", "queued"] as const;
const BOT_ROLES = ["implementer", "reviewer", "planner", "operator"] as const;
const BOT_PROVIDERS = ["codex", "claude", "gemini"] as const;
const TRANSPORT_MODES = ["aether-hub", "local-only"] as const;
const PIPELINE_STAGES = ["plan", "build", "test", "review", "release"] as const;
const PIPELINE_STATUS = ["queued", "running", "succeeded", "failed"] as const;

/** Deterministic 32-bit PRNG (mulberry32), identical to `generate-dataset.mjs`. */
export function createBenchRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(random: () => number, list: readonly T[]): T {
  return list[Math.floor(random() * list.length)];
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

function isoTime(offsetMs: number): string {
  return new Date(BASE_TIME_MS + offsetMs).toISOString();
}

function hex(random: () => number, digits = 8): string {
  let value = Math.floor(random() * 0xffffffff)
    .toString(16)
    .padStart(8, "0");
  while (value.length < digits) {
    value += value;
  }
  return value.slice(0, digits);
}

export interface BenchDataset {
  readonly bots: readonly BotSummary[];
  readonly projects: PaProjectsDto;
  readonly pipelines: readonly PipelineSummary[];
  readonly sessions: readonly SessionSummary[];
  readonly sessionDetails: ReadonlyMap<string, SessionDetail>;
  readonly traceEvents: readonly TraceEvent[];
  readonly logLines: readonly LogLine[];
  readonly digest: string;
}

/** Build the whole frozen dataset in memory; pure and deterministic. */
export function buildBenchDataset(seed: number = BENCH_S_STANDARD.seed): BenchDataset {
  const random = createBenchRandom(seed);

  const bots: BotSummary[] = [];
  for (let index = 1; index <= BENCH_S_STANDARD.bots; index += 1) {
    bots.push({
      id: `bot-${pad(index, 3)}`,
      role: pick(random, BOT_ROLES),
      provider: pick(random, BOT_PROVIDERS),
      transportMode: pick(random, TRANSPORT_MODES),
      status: index % 3 === 0 ? null : pick(random, ["idle", "busy", "offline"] as const),
      model: index % 4 === 0 ? null : `model-${pick(random, ["a", "b", "c"] as const)}`,
    });
  }

  const projects = [];
  for (let index = 1; index <= BENCH_S_STANDARD.projects; index += 1) {
    projects.push({
      id: `proj-${pad(index, 3)}`,
      factoryId: `factory-${pad(((index - 1) % 5) + 1, 2)}`,
      riskLevel: index % 3 === 0 ? null : pick(random, ["low", "medium", "high"] as const),
      baseSha: index % 5 === 0 ? null : hex(random, 12),
      checks: index % 2 === 0 ? ["lint", "test"] : [],
    });
  }

  const pipelines: PipelineSummary[] = [];
  for (let index = 1; index <= BENCH_S_STANDARD.projects * 2; index += 1) {
    pipelines.push({
      id: `pipe-${pad(index, 4)}`,
      name: `Synthetic pipeline ${pad(index, 4)}`,
      stage: pick(random, PIPELINE_STAGES),
      status: pick(random, PIPELINE_STATUS),
      updatedAt: isoTime(index * 30_000),
    });
  }

  const sessions: SessionSummary[] = [];
  const sessionDetails = new Map<string, SessionDetail>();
  for (let index = 1; index <= BENCH_S_STANDARD.workOrders; index += 1) {
    const summary: SessionSummary = {
      id: `wo-${pad(index, 4)}`,
      projectId: `proj-${pad(((index - 1) % BENCH_S_STANDARD.projects) + 1, 3)}`,
      runId: `run-${pad(index, 4)}`,
      title: index % 3 === 0 ? null : `Synthetic work order ${pad(index, 4)}`,
      status: pick(random, SESSION_STATUS),
      result: index % 5 === 0 ? null : `synthetic-result-${pad(index, 4)}`,
      progressStage: `${(index % 6) + 1}/6`,
      exitCode: index % 4 === 0 ? 0 : index % 4 === 2 ? 1 : null,
    };
    sessions.push(summary);
    sessionDetails.set(summary.id, {
      ...summary,
      startedAt: isoTime(index * 60_000),
      finishedAt: index % 2 === 0 ? isoTime(index * 60_000 + 45_000) : null,
      owner: index % 3 === 0 ? null : pick(random, BOT_PROVIDERS),
      model: index % 4 === 0 ? null : `model-${pick(random, ["a", "b", "c"] as const)}`,
      attempt: index % 7 === 0 ? null : (index % 3) + 1,
      summary: index % 6 === 0 ? null : `synthetic summary ${pad(index, 4)}`,
    });
  }

  const traceEvents: TraceEvent[] = [];
  for (let seq = 1; seq <= BENCH_S_STANDARD.traceEvents; seq += 1) {
    traceEvents.push({
      seq,
      event: pick(random, TRACE_EVENT_NAMES),
      data: { seq, detail: `synthetic event ${pad(seq, 6)}`, nonce: hex(random, 12) },
    });
  }

  const logLines: LogLine[] = [];
  for (let seq = 1; seq <= BENCH_S_STANDARD.logLines; seq += 1) {
    logLines.push({
      seq,
      stream: seq % 2 === 0 ? "stdout" : "stderr",
      text: `synthetic log line ${pad(seq, 6)} level=${pick(random, LOG_LEVELS)} detail=${hex(random)}`,
      at: isoTime(seq * 250),
    });
  }

  const digest = createHash("sha256")
    .update(
      JSON.stringify({ seed, bots, projects, pipelines, sessions, traceEvents, logLines }),
      "utf8",
    )
    .digest("hex");

  return {
    bots,
    projects: { projects },
    pipelines,
    sessions,
    sessionDetails,
    traceEvents,
    logLines,
    digest,
  };
}

export const BENCH_FACTORY_ID = "factory-01";

/** Deterministic scope for the `n`-th project (1-based). */
export function benchScope(index: number): ScopeSelector {
  const projectId = `proj-${pad(index, 3)}`;
  return { factoryId: `factory-${pad(((index - 1) % 5) + 1, 2)}`, projectId };
}

/** Pipelines that belong to one scope (10 per project, deterministic slice). */
export function pipelinesForScope(
  dataset: BenchDataset,
  scope: ScopeSelector,
): readonly PipelineSummary[] {
  const projectIndex = Number.parseInt(scope.projectId.slice("proj-".length), 10);
  const start = ((projectIndex - 1) * 2) % dataset.pipelines.length;
  return dataset.pipelines.slice(start, start + 10);
}

/** Work orders that belong to one scope (the "filter" proxy, see docs). */
export function sessionsForScope(
  dataset: BenchDataset,
  scope: ScopeSelector,
): readonly SessionSummary[] {
  return dataset.sessions.filter((session) => session.projectId === scope.projectId);
}

/**
 * Bench-only `ViewSources` injection point. Production defaults are never
 * touched: this object is passed explicitly by the bench harness.
 */
export function createBenchViewSources(dataset: BenchDataset): ViewSources {
  return {
    pipelines: {
      available: true,
      unavailableReason: "",
      list: async ({ scope }) => pipelinesForScope(dataset, scope),
    },
    sessions: {
      available: true,
      unavailableReason: "",
      list: async (scope) => (scope === null ? dataset.sessions : sessionsForScope(dataset, scope)),
      detail: async (sessionId) => {
        const detail = dataset.sessionDetails.get(sessionId);
        if (detail === undefined) {
          throw new Error(`unknown bench work order: ${sessionId}`);
        }
        return detail;
      },
    },
    logs: {
      available: true,
      unavailableReason: "",
      load: async ({ afterSeq }) => {
        const from = afterSeq ?? 0;
        const lines = dataset.logLines.slice(from);
        const snapshot: LogSnapshot = {
          lines,
          gap: null,
          nextAfterSeq: lines.length === 0 ? null : lines[lines.length - 1].seq,
          complete: true,
        };
        return snapshot;
      },
    },
    traces: {
      available: true,
      unavailableReason: "",
      load: async ({ afterSeq }) => {
        const from = afterSeq ?? 0;
        const events = dataset.traceEvents.slice(from);
        const snapshot: TraceSnapshot = {
          events,
          gap: null,
          nextAfterSeq: events.length === 0 ? null : events[events.length - 1].seq,
        };
        return snapshot;
      },
    },
    bots: {
      available: true,
      unavailableReason: "",
      list: async () => dataset.bots,
    },
  };
}
