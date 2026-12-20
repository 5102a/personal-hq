import { useState } from "react";
import { StatePanel } from "../components/StatePanel";
import type { ViewState } from "./data/state";
import type { TraceSnapshot } from "./data/types";
import { formatJsonValue, formatUnknown } from "./format";
import { useSelectedScope } from "./hooks/useSelectedScope";
import { useTracesViewState } from "./hooks/useViewData";

export interface TraceListViewProps {
  readonly state: ViewState<TraceSnapshot>;
  readonly afterSeq: number | null;
  readonly onResume: (afterSeq: number) => void;
  readonly onRetry?: () => void;
}

function cursorNote(afterSeq: number | null): string {
  const label = afterSeq === null ? "null（从头读取）" : String(afterSeq);
  return `afterSeq 为半开游标：仅返回 seq > afterSeq 的事件（升序）；当前 afterSeq = ${label}。`;
}

export function TraceListView({ state, afterSeq, onResume, onRetry }: TraceListViewProps) {
  if (state.status !== "ok") {
    return (
      <div className="hq-view" data-testid="trace-list-view">
        <section className="hq-wb-card" data-testid="trace-list-card">
          <h3 className="hq-wb-card-title">Trace 事件列表</h3>
          <p className="hq-wb-muted" data-testid="trace-cursor-note">
            {cursorNote(afterSeq)}
          </p>
          <StatePanel testId="trace-list-state" state={state} onRetry={onRetry} />
        </section>
      </div>
    );
  }

  const snapshot = state.data;
  const gap = snapshot.gap;
  const gapResumeAfterSeq = gap?.resumeAfterSeq ?? null;
  const nextAfterSeq = snapshot.nextAfterSeq;

  return (
    <div className="hq-view" data-testid="trace-list-view">
      <section className="hq-wb-card" data-testid="trace-list-card">
        <h3 className="hq-wb-card-title">Trace 事件列表</h3>
        <p className="hq-wb-muted" data-testid="trace-cursor-note">
          {cursorNote(afterSeq)}
        </p>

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

        {snapshot.events.length === 0 ? (
          <p className="hq-wb-muted" data-testid="trace-list-empty">
            {gap !== null
              ? "缺口区间无已保留事件，未补齐区间为 unknown。"
              : "暂无 Trace 事件。"}
          </p>
        ) : (
          <ol className="hq-view-list" data-testid="trace-event-list">
            {snapshot.events.map((event) => (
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
      </section>
    </div>
  );
}

export default function TraceListSection() {
  const scope = useSelectedScope();
  const [afterSeq, setAfterSeq] = useState<number | null>(null);
  const traces = useTracesViewState(scope, afterSeq);
  return (
    <TraceListView
      state={traces.state}
      afterSeq={afterSeq}
      onResume={setAfterSeq}
      onRetry={traces.retry}
    />
  );
}
