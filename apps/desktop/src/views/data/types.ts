import type { JsonValue } from "../../ipc";
import type { ScopeSelector } from "../../store/queryKeys";

/** One read-only pipeline entry projected for the projects view. */
export interface PipelineSummary {
  readonly id: string;
  readonly name: string;
  readonly stage: string | null;
  readonly status: string | null;
  readonly updatedAt: string | null;
}

/** Session list row. `null` fields mean the source did not report a value. */
export interface SessionSummary {
  readonly id: string;
  readonly projectId: string | null;
  readonly runId: string | null;
  readonly title: string | null;
  readonly status: string | null;
  readonly result: string | null;
  readonly progressStage: string | null;
  readonly exitCode: number | null;
}

/** Session detail projection; every optional field renders as `unknown` when null. */
export interface SessionDetail extends SessionSummary {
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly owner: string | null;
  readonly model: string | null;
  readonly attempt: number | null;
  readonly summary: string | null;
}

/** One retained log line. `seq` is the authoritative monotonic cursor. */
export interface LogLine {
  readonly seq: number;
  readonly stream: string;
  readonly text: string;
  readonly at: string | null;
}

/**
 * Mirrors the Rust `StreamGap` (`stream_buffer.rs`) so the renderer can show
 * gaps and resynchronize with `afterSeq` without inventing a second shape.
 */
export interface StreamGap {
  readonly kind: "stream_gap";
  readonly fromSeq: number | null;
  readonly toSeq: number | null;
  readonly lastContinuousSeq: number | null;
  readonly observedSeq: number | null;
  readonly resumeAfterSeq: number | null;
  readonly reason: string;
}

export interface LogSnapshot {
  readonly lines: readonly LogLine[];
  readonly gap: StreamGap | null;
  readonly nextAfterSeq: number | null;
  readonly complete: boolean;
}

/** Mirrors the Rust `BufferedEvent` (`stream_buffer.rs`). */
export interface TraceEvent {
  readonly seq: number;
  readonly event: string;
  readonly data: JsonValue;
}

export interface TraceSnapshot {
  readonly events: readonly TraceEvent[];
  readonly gap: StreamGap | null;
  readonly nextAfterSeq: number | null;
}

/** Read-only SF bot directory row. */
export interface BotSummary {
  readonly id: string;
  readonly role: string | null;
  readonly provider: string | null;
  readonly transportMode: string | null;
  readonly status: string | null;
  readonly model: string | null;
}

export interface PipelinesRequest {
  readonly scope: ScopeSelector;
}

export interface LogsRequest {
  readonly sessionId: string;
  readonly afterSeq: number | null;
}

export interface TracesRequest {
  readonly scope: ScopeSelector | null;
  readonly afterSeq: number | null;
}
