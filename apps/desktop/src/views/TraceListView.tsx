import { useEffect, useMemo, useState } from "react";
import { StatePanel } from "../components/StatePanel";
import {
  describeIpcError,
  sfResumeTraceStream,
  type TraceReplayMode,
  type TraceStreamBatchDto,
  type TraceStreamGapDto,
  type TraceTimelineDto,
  type TracesResponseDto,
} from "../ipc";
import type { ViewState } from "./data/state";
import type { TraceSnapshot } from "./data/types";
import { formatJsonValue, formatUnknown } from "./format";
import { useSelectedScope } from "./hooks/useSelectedScope";
import {
  useTraceListQuery,
  useTraceTimelineQuery,
} from "./hooks/useSfReadonly";
import { useTracesViewState } from "./hooks/useViewData";
import { applyTraceStreamBatches } from "./traceReplay";

export interface TraceListViewProps {
  readonly state: ViewState<TraceSnapshot>;
  readonly afterSeq: number | null;
  readonly onResume: (afterSeq: number) => void;
  readonly onRetry?: () => void;
  /** SF trace list (`sf_list_traces`) used to choose a run for replay. */
  readonly tracesState?: ViewState<TracesResponseDto>;
  readonly onRetryTraces?: () => void;
  readonly selectedRunId?: string | null;
  readonly onSelectRun?: (runId: string) => void;
  /** SF trace timeline (`sf_get_trace_timeline`) for the selected run. */
  readonly timelineState?: ViewState<TraceTimelineDto>;
  readonly onRetryTimeline?: () => void;
  readonly replayMode?: TraceReplayMode;
  readonly onReplayModeChange?: (mode: TraceReplayMode) => void;
  readonly streamGaps?: readonly TraceStreamGapDto[];
  readonly onResumeStream?: (afterSeq: number) => void;
  readonly streaming?: boolean;
  readonly streamNote?: string | null;
}

function cursorNote(afterSeq: number | null): string {
  const label = afterSeq === null ? "null（从头读取）" : String(afterSeq);
  return `afterSeq 为半开游标：仅返回 seq > afterSeq 的事件（升序）；当前 afterSeq = ${label}。`;
}

function ReplayPanel({
  tracesState,
  onRetryTraces,
  selectedRunId,
  onSelectRun,
  timelineState,
  onRetryTimeline,
  replayMode,
  onReplayModeChange,
  streamGaps = [],
  onResumeStream,
  streaming = false,
  streamNote = null,
}: {
  readonly tracesState?: ViewState<TracesResponseDto>;
  readonly onRetryTraces?: () => void;
  readonly selectedRunId?: string | null;
  readonly onSelectRun?: (runId: string) => void;
  readonly timelineState?: ViewState<TraceTimelineDto>;
  readonly onRetryTimeline?: () => void;
  readonly replayMode?: TraceReplayMode;
  readonly onReplayModeChange?: (mode: TraceReplayMode) => void;
  readonly streamGaps?: readonly TraceStreamGapDto[];
  readonly onResumeStream?: (afterSeq: number) => void;
  readonly streaming?: boolean;
  readonly streamNote?: string | null;
}) {
  const effectiveMode: TraceReplayMode =
    replayMode ?? (timelineState?.status === "ok" ? timelineState.data.replay.mode : "first_anomaly");

  const visibleEvents = useMemo(() => {
    if (timelineState?.status !== "ok") {
      return [];
    }
    const timeline = timelineState.data;
    const cutoff = timeline.replay.truncatedAfterSeq;
    if (timeline.replay.mode === "first_anomaly" && cutoff !== null) {
      // Defense in depth: post-anomaly events must never reach the DOM even if
      // a host projection regressed and returned them.
      return timeline.events.filter((event) => event.seq <= cutoff);
    }
    return timeline.events;
  }, [timelineState]);

  const resumeCursor =
    timelineState?.status === "ok"
      ? Math.max(
          timelineState.data.coverage.lastSeq,
          ...visibleEvents.map((event) => event.seq),
        )
      : 0;

  return (
    <section className="hq-wb-card" data-testid="trace-replay-card">
      <h3 className="hq-wb-card-title">Trace 时间轴回放</h3>

      {tracesState !== undefined && (
        <div className="hq-view-list" data-testid="trace-run-selector">
          <p className="hq-wb-muted">Trace 运行列表（只读 sf_list_traces）：</p>
          {tracesState.status === "ok" ? (
            tracesState.data.traces.length === 0 ? (
              <p className="hq-wb-muted" data-testid="trace-run-selector-empty">
                该项目暂无 Trace 记录。
              </p>
            ) : (
              <ul className="hq-view-list">
                {tracesState.data.traces.map((trace, index) => {
                  const runId = trace.runId;
                  const selected = runId !== null && runId === selectedRunId;
                  return (
                    <li key={`${runId ?? "trace"}-${index}`}>
                      <button
                        type="button"
                        className={`hq-wb-btn${selected ? " is-active" : ""}`}
                        aria-pressed={selected}
                        disabled={runId === null || onSelectRun === undefined}
                        data-testid="trace-run-option"
                        data-run-id={runId ?? ""}
                        onClick={() => {
                          if (runId !== null) {
                            onSelectRun?.(runId);
                          }
                        }}
                      >
                        runId={formatUnknown(runId)} · status={formatUnknown(trace.status)} ·
                        delivery={formatUnknown(trace.delivery)} · live={formatUnknown(trace.live)}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )
          ) : (
            <StatePanel testId="trace-runs-state" state={tracesState} onRetry={onRetryTraces} />
          )}
        </div>
      )}

      {timelineState !== undefined && (
        <>
          <div className="hq-wb-toolbar" data-testid="trace-replay-modes">
            <button
              type="button"
              className={`hq-wb-btn${effectiveMode === "first_anomaly" ? " is-active" : ""}`}
              aria-pressed={effectiveMode === "first_anomaly"}
              disabled={onReplayModeChange === undefined}
              data-testid="trace-replay-mode-first_anomaly"
              onClick={() => onReplayModeChange?.("first_anomaly")}
            >
              首次异常定位（截断后续尝试）
            </button>
            <button
              type="button"
              className={`hq-wb-btn${effectiveMode === "live" ? " is-active" : ""}`}
              aria-pressed={effectiveMode === "live"}
              disabled={onReplayModeChange === undefined}
              data-testid="trace-replay-mode-live"
              onClick={() => onReplayModeChange?.("live")}
            >
              实时全量
            </button>
          </div>

          {timelineState.status !== "ok" ? (
            <StatePanel
              testId="trace-timeline-state"
              state={timelineState}
              onRetry={onRetryTimeline}
            />
          ) : (
            (() => {
              const timeline = timelineState.data;
              const replay = timeline.replay;
              const anomaly = replay.firstAnomaly;
              return (
                <div data-testid="trace-replay-panel" data-mode={replay.mode}>
                  <p className="hq-wb-muted" data-testid="trace-replay-summary">
                    runId={formatUnknown(timeline.summary.runId)} · status=
                    {formatUnknown(timeline.summary.status)} · local=
                    {formatUnknown(timeline.summary.local)} · delivery=
                    {formatUnknown(timeline.summary.delivery)} · live=
                    {formatUnknown(timeline.summary.live)} · updatedAt=
                    {formatUnknown(timeline.summary.updatedAt)} · coverageComplete=
                    {String(timeline.coverage.complete)} · lastSeq=
                    {formatUnknown(timeline.coverage.lastSeq)}
                  </p>

                  <div className="hq-view-gap" data-testid="trace-replay-anomaly">
                    <p className="hq-wb-card-title">首次异常定位（按事件 seq 最小）</p>
                    {anomaly === null ? (
                      <p data-testid="trace-anomaly-none">
                        未定位到异常（无失败 / 取消 / 未知事件）。
                      </p>
                    ) : (
                      <p data-testid="trace-anomaly-detail">
                        seq={formatUnknown(anomaly.seq)} · origin={formatUnknown(anomaly.origin)} ·
                        kind={formatUnknown(anomaly.kind)} · type={formatUnknown(anomaly.type)} ·
                        status={formatUnknown(anomaly.status)} · spanId=
                        {formatUnknown(anomaly.spanId)} · nodeId={formatUnknown(anomaly.nodeId)} ·
                        stage={formatUnknown(anomaly.stage)} · role={formatUnknown(anomaly.role)} ·
                        attempt={formatUnknown(anomaly.attempt)} · providerId=
                        {formatUnknown(anomaly.providerId)} · model={formatUnknown(anomaly.model)} ·
                        tool={formatUnknown(anomaly.tool)} · taskId={formatUnknown(anomaly.taskId)} ·
                        reason={formatUnknown(anomaly.reason)} · source=
                        {formatUnknown(anomaly.source)}
                      </p>
                    )}
                  </div>

                  {replay.truncated && (
                    <div className="hq-view-gap" role="status" data-testid="trace-replay-truncated">
                      已定位首次异常（seq={formatUnknown(replay.truncatedAfterSeq)}）：后续尝试不可见
                      （已截断 {replay.truncatedEventCount} 条事件）。
                    </div>
                  )}

                  <p className="hq-wb-card-title">改派点（retry / provider / model / attempt）</p>
                  {replay.reassignments.length === 0 ? (
                    <p className="hq-wb-muted" data-testid="trace-reassignment-empty">
                      未发现改派点。
                    </p>
                  ) : (
                    <ol className="hq-view-list" data-testid="trace-reassignment-list">
                      {replay.reassignments.map((marker, index) => (
                        <li
                          key={`${marker.atSeq}-${marker.kind}-${index}`}
                          data-testid="trace-reassignment-row"
                          data-kind={marker.kind}
                          data-at-seq={marker.atSeq}
                          data-redacted={marker.redacted ? "true" : "false"}
                        >
                          atSeq={marker.atSeq} · kind={marker.kind} ·{" "}
                          {marker.redacted ? (
                            <span data-testid="trace-reassignment-redacted">
                              后续尝试不可见（已脱敏）
                            </span>
                          ) : (
                            <span>
                              spanId={formatUnknown(marker.spanId)} · previousSpanId=
                              {formatUnknown(marker.previousSpanId)} · fromProviderId=
                              {formatUnknown(marker.fromProviderId)} · toProviderId=
                              {formatUnknown(marker.toProviderId)} · fromModel=
                              {formatUnknown(marker.fromModel)} · toModel=
                              {formatUnknown(marker.toModel)} · fromAttempt=
                              {formatUnknown(marker.fromAttempt)} · toAttempt=
                              {formatUnknown(marker.toAttempt)} · reason=
                              {formatUnknown(marker.reason)}
                            </span>
                          )}
                        </li>
                      ))}
                    </ol>
                  )}

                  {(timeline.coverage.gaps.length > 0 ||
                    (streamGaps?.length ?? 0) > 0 ||
                    timeline.coverage.issues.length > 0 ||
                    !timeline.coverage.complete) && (
                    <div className="hq-view-gap" data-testid="trace-gap-unknown-panel">
                      <p className="hq-wb-card-title">事件缺口（缺失区间一律 unknown）</p>
                      <ul className="hq-view-list" data-testid="trace-gap-unknown-list">
                        {timeline.coverage.gaps.map((gap, index) => (
                          <li
                            key={`coverage-${gap.from}-${gap.to}-${index}`}
                            data-testid="trace-gap-unknown"
                          >
                            seq {gap.from}..{gap.to}：事件缺口，区间内显示 unknown（不伪造事件）。
                          </li>
                        ))}
                        {(streamGaps ?? []).map((gap, index) => (
                          <li
                            key={`stream-${gap.fromSeq ?? "unknown"}-${gap.toSeq ?? "unknown"}-${index}`}
                            data-testid="trace-gap-unknown"
                          >
                            stream_gap {gap.kind}：fromSeq={formatUnknown(gap.fromSeq)} → toSeq=
                            {formatUnknown(gap.toSeq)} · lastContinuousSeq=
                            {formatUnknown(gap.lastContinuousSeq)} · observedSeq=
                            {formatUnknown(gap.observedSeq)} · resumeAfterSeq=
                            {formatUnknown(gap.resumeAfterSeq)} · reason={formatUnknown(gap.reason)} ·
                            未补齐区间显示 unknown。
                          </li>
                        ))}
                        {timeline.coverage.issues.map((issue, index) => (
                          <li key={`issue-${index}`} data-testid="trace-coverage-issue">
                            coverage issue：{issue}（unknown）
                          </li>
                        ))}
                        {!timeline.coverage.complete && (
                          <li data-testid="trace-coverage-incomplete">
                            coverage.complete=false：pending={timeline.coverage.pending}，未确认部分按
                            unknown 处理。
                          </li>
                        )}
                      </ul>
                    </div>
                  )}

                  <p className="hq-wb-card-title">时间轴事件（可见部分）</p>
                  {visibleEvents.length === 0 ? (
                    <p className="hq-wb-muted" data-testid="trace-timeline-empty">
                      暂无可见 Trace 时间轴事件。
                    </p>
                  ) : (
                    <ol className="hq-view-list" data-testid="trace-timeline-event-list">
                      {visibleEvents.map((event) => (
                        <li
                          key={event.seq}
                          data-testid="trace-timeline-event-row"
                          data-seq={event.seq}
                        >
                          <span className="hq-log-seq">seq={event.seq}</span>{" "}
                          <strong>{formatUnknown(event.type)}</strong>{" "}
                          <span>status={formatUnknown(event.status)}</span> ·{" "}
                          <span>kind={formatUnknown(event.kind)}</span> ·{" "}
                          <span>nodeId={formatUnknown(event.nodeId)}</span> ·{" "}
                          <span>role={formatUnknown(event.role)}</span> ·{" "}
                          <span>attempt={formatUnknown(event.attempt)}</span> ·{" "}
                          <span>providerId={formatUnknown(event.providerId)}</span> ·{" "}
                          <span>model={formatUnknown(event.model)}</span> ·{" "}
                          <span>reason={formatUnknown(event.reason)}</span>
                        </li>
                      ))}
                    </ol>
                  )}

                  {(onResumeStream !== undefined || streamNote !== null) && (
                    <div data-testid="trace-stream-controls">
                      {onResumeStream !== undefined && (
                        <button
                          type="button"
                          className="hq-wb-btn"
                          disabled={streaming}
                          data-testid="trace-stream-resume"
                          onClick={() => onResumeStream(resumeCursor)}
                        >
                          {streaming
                            ? "流式续读中…"
                            : `续读事件流（afterSeq=${resumeCursor}）`}
                        </button>
                      )}
                      {streamNote !== null && (
                        <p className="hq-wb-muted" data-testid="trace-stream-note">
                          {streamNote}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              );
            })()
          )}
        </>
      )}
    </section>
  );
}

export function TraceListView({
  state,
  afterSeq,
  onResume,
  onRetry,
  tracesState,
  onRetryTraces,
  selectedRunId,
  onSelectRun,
  timelineState,
  onRetryTimeline,
  replayMode,
  onReplayModeChange,
  streamGaps,
  onResumeStream,
  streaming,
  streamNote,
}: TraceListViewProps) {
  const showReplayPanel = tracesState !== undefined || timelineState !== undefined;
  const gap = state.status === "ok" ? state.data.gap : null;
  const gapResumeAfterSeq = gap?.resumeAfterSeq ?? null;
  const nextAfterSeq = state.status === "ok" ? state.data.nextAfterSeq : null;

  return (
    <div className="hq-view" data-testid="trace-list-view">
      <section className="hq-wb-card" data-testid="trace-list-card">
        <h3 className="hq-wb-card-title">Trace 事件列表</h3>
        <p className="hq-wb-muted" data-testid="trace-cursor-note">
          {cursorNote(afterSeq)}
        </p>

        {state.status !== "ok" ? (
          <StatePanel testId="trace-list-state" state={state} onRetry={onRetry} />
        ) : (
          <>
            {gap !== null && (
              <div className="hq-view-gap" role="status" data-testid="trace-gap-notice">
                <p className="hq-wb-card-title">事件流缺口：{gap.kind}</p>
                <p>
                  缺口区间 fromSeq={formatUnknown(gap.fromSeq)} → toSeq={formatUnknown(gap.toSeq)}；
                  lastContinuousSeq={formatUnknown(gap.lastContinuousSeq)}；observedSeq=
                  {formatUnknown(gap.observedSeq)}；resumeAfterSeq={formatUnknown(gap.resumeAfterSeq)}。
                </p>
                <p>{gap.reason}</p>
                <p>未补齐区间一律显示 unknown，不伪造事件。</p>
                {gapResumeAfterSeq !== null && (
                  <button
                    type="button"
                    className="hq-wb-btn"
                    data-testid="trace-resume"
                    onClick={() => onResume(gapResumeAfterSeq)}
                  >
                    按 afterSeq={gapResumeAfterSeq} 续读
                  </button>
                )}
              </div>
            )}

            {state.data.events.length === 0 ? (
              <p className="hq-wb-muted" data-testid="trace-list-empty">
                {gap !== null
                  ? "缺口区间无已保留事件，未补齐区间为 unknown。"
                  : "暂无 Trace 事件。"}
              </p>
            ) : (
              <ol className="hq-view-list" data-testid="trace-event-list">
                {state.data.events.map((event) => (
                  <li key={event.seq} data-testid="trace-event-row" data-seq={event.seq}>
                    <span className="hq-log-seq">seq={event.seq}</span>{" "}
                    <strong>{formatUnknown(event.event)}</strong>{" "}
                    <code>{formatJsonValue(event.data)}</code>
                  </li>
                ))}
              </ol>
            )}

            <p className="hq-wb-muted" data-testid="trace-next-cursor">
              下一游标 afterSeq={formatUnknown(nextAfterSeq)}（半开：下一次请求仅返回 seq &gt;{" "}
              {formatUnknown(nextAfterSeq)} 的事件）。
            </p>

            {gap === null && nextAfterSeq !== null && (
              <button
                type="button"
                className="hq-wb-btn"
                data-testid="trace-load-more"
                onClick={() => onResume(nextAfterSeq)}
              >
                续读（afterSeq={nextAfterSeq}）
              </button>
            )}
          </>
        )}
      </section>

      {showReplayPanel && (
        <ReplayPanel
          tracesState={tracesState}
          onRetryTraces={onRetryTraces}
          selectedRunId={selectedRunId}
          onSelectRun={onSelectRun}
          timelineState={timelineState}
          onRetryTimeline={onRetryTimeline}
          replayMode={replayMode}
          onReplayModeChange={onReplayModeChange}
          streamGaps={streamGaps}
          onResumeStream={onResumeStream}
          streaming={streaming}
          streamNote={streamNote}
        />
      )}
    </div>
  );
}

export default function TraceListSection() {
  const scope = useSelectedScope();
  const scopeKey = scope === null ? "" : `${scope.factoryId}/${scope.projectId}`;
  const [afterSeq, setAfterSeq] = useState<number | null>(null);
  const [selectedRun, setSelectedRun] = useState<{
    readonly scopeKey: string;
    readonly runId: string;
  } | null>(null);
  const [replayMode, setReplayMode] = useState<TraceReplayMode>("first_anomaly");
  const [streamAccumulator, setStreamAccumulator] = useState<{
    readonly runId: string;
    readonly batches: readonly TraceStreamBatchDto[];
  } | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [streamNote, setStreamNote] = useState<string | null>(null);

  const traces = useTracesViewState(scope, afterSeq);
  const traceList = useTraceListQuery(scope);
  const selectedRunId =
    selectedRun !== null && selectedRun.scopeKey === scopeKey ? selectedRun.runId : null;
  const defaultRunId =
    traceList.state.status === "ok"
      ? traceList.state.data.traces[0]?.runId ?? null
      : null;
  const effectiveRunId = selectedRunId ?? defaultRunId;
  const timelineQuery = useTraceTimelineQuery(scope, effectiveRunId, replayMode);

  useEffect(() => {
    setSelectedRun(null);
    setStreamAccumulator(null);
    setStreamNote(null);
    setAfterSeq(null);
  }, [scopeKey]);

  useEffect(() => {
    setStreamAccumulator(null);
    setStreamNote(null);
  }, [replayMode, effectiveRunId]);

  const mergedTimeline = useMemo((): {
    readonly state: ViewState<TraceTimelineDto>;
    readonly gaps: readonly TraceStreamGapDto[];
  } => {
    if (
      timelineQuery.state.status !== "ok" ||
      streamAccumulator === null ||
      effectiveRunId === null ||
      streamAccumulator.runId !== effectiveRunId
    ) {
      return { state: timelineQuery.state, gaps: [] };
    }
    const accumulated = applyTraceStreamBatches(
      timelineQuery.state.data,
      streamAccumulator.batches,
    );
    return {
      state: { status: "ok", data: accumulated.timeline },
      gaps: accumulated.gaps,
    };
  }, [timelineQuery.state, streamAccumulator, effectiveRunId]);

  const handleResumeStream = async (after: number) => {
    if (scope === null || effectiveRunId === null || streaming) {
      return;
    }
    setStreaming(true);
    setStreamNote(null);
    try {
      const batch = await sfResumeTraceStream(
        scope.factoryId,
        scope.projectId,
        effectiveRunId,
        after,
        { maxEvents: 500, idleMs: 400 },
      );
      setStreamAccumulator((current) =>
        current !== null && current.runId === effectiveRunId
          ? { runId: effectiveRunId, batches: [...current.batches, batch] }
          : { runId: effectiveRunId, batches: [batch] },
      );
      setStreamNote(
        `流式续读完成：收到 ${batch.events.length} 条事件，gaps=${batch.gaps.length}，closed=${String(
          batch.closed,
        )}，truncated=${String(batch.truncated)}，nextAfterSeq=${batch.nextAfterSeq}。`,
      );
    } catch (error) {
      setStreamNote(`流式续读失败：${describeIpcError(error).code}`);
    } finally {
      setStreaming(false);
    }
  };

  return (
    <TraceListView
      state={traces.state}
      afterSeq={afterSeq}
      onResume={setAfterSeq}
      onRetry={traces.retry}
      tracesState={traceList.state}
      onRetryTraces={traceList.retry}
      selectedRunId={effectiveRunId}
      onSelectRun={(runId) => setSelectedRun({ scopeKey, runId })}
      timelineState={mergedTimeline.state}
      onRetryTimeline={timelineQuery.retry}
      replayMode={replayMode}
      onReplayModeChange={setReplayMode}
      streamGaps={mergedTimeline.gaps}
      onResumeStream={(after) => void handleResumeStream(after)}
      streaming={streaming}
      streamNote={streamNote}
    />
  );
}
