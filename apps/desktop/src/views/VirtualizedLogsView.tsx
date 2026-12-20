import { useState } from "react";
import { StatePanel } from "../components/StatePanel";
import { VirtualList } from "../components/VirtualList";
import type { ViewState } from "./data/state";
import type { LogSnapshot } from "./data/types";
import { formatBooleanUnknown, formatUnknown } from "./format";
import { useLogsViewState } from "./hooks/useViewData";

export interface VirtualizedLogsViewProps {
  readonly sessionId: string | null;
  readonly state: ViewState<LogSnapshot>;
  readonly onResume?: (afterSeq: number) => void;
  readonly onRetry?: () => void;
  readonly rowHeight?: number;
  readonly viewportHeight?: number;
}

export function VirtualizedLogsView({
  sessionId,
  state,
  onResume,
  onRetry,
  rowHeight = 20,
  viewportHeight = 320,
}: VirtualizedLogsViewProps) {
  if (state.status !== "ok") {
    return (
      <div className="hq-view" data-testid="logs-view">
        <section className="hq-wb-card" data-testid="logs-card">
          <h3 className="hq-wb-card-title">会话日志（虚拟化）</h3>
          <p className="hq-wb-muted" data-testid="logs-session">
            sessionId：{formatUnknown(sessionId)}
          </p>
          <StatePanel testId="logs-state" state={state} onRetry={onRetry} />
        </section>
      </div>
    );
  }

  const snapshot = state.data;
  const gap = snapshot.gap;
  const gapResumeAfterSeq = gap?.resumeAfterSeq ?? null;
  const nextAfterSeq = snapshot.nextAfterSeq;

  return (
    <div className="hq-view" data-testid="logs-view">
      <section className="hq-wb-card" data-testid="logs-card">
        <h3 className="hq-wb-card-title">会话日志（虚拟化）</h3>
        <p className="hq-wb-muted" data-testid="logs-session">
          sessionId：{formatUnknown(sessionId)}
        </p>

        {gap !== null && (
          <div className="hq-view-gap" role="status" data-testid="logs-gap-notice">
            <p className="hq-wb-card-title">事件流缺口：{gap.kind}</p>
            <p>
              缺口区间 fromSeq={formatUnknown(gap.fromSeq)} → toSeq={formatUnknown(gap.toSeq)}；
              lastContinuousSeq={formatUnknown(gap.lastContinuousSeq)}；observedSeq=
              {formatUnknown(gap.observedSeq)}；resumeAfterSeq={formatUnknown(gap.resumeAfterSeq)}。
            </p>
            <p>{gap.reason}</p>
            <p>未补齐区间一律显示 unknown，不伪造日志行。</p>
            {gapResumeAfterSeq !== null && onResume !== undefined && (
              <button
                type="button"
                className="hq-wb-btn"
                data-testid="logs-resume"
                onClick={() => onResume(gapResumeAfterSeq)}
              >
                按 afterSeq={gapResumeAfterSeq} 续读
              </button>
            )}
          </div>
        )}

        <p className="hq-wb-muted" data-testid="logs-summary">
          共 <span data-testid="logs-total-count">{snapshot.lines.length}</span> 行；续读游标 afterSeq=
          {formatUnknown(nextAfterSeq)}；complete={formatBooleanUnknown(snapshot.complete)}。
        </p>

        {snapshot.lines.length === 0 ? (
          <p className="hq-wb-muted" data-testid="logs-empty">
            {gap !== null
              ? "缺口区间无已保留日志行，未补齐区间为 unknown。"
              : "该会话暂无日志输出。"}
          </p>
        ) : (
          <VirtualList
            items={snapshot.lines}
            rowHeight={rowHeight}
            height={viewportHeight}
            testId="virtual-log-list"
            getKey={(line) => line.seq}
            renderRow={(line) => (
              <div className="hq-log-row" data-testid="virtual-log-row" data-seq={line.seq}>
                <span className="hq-log-seq">#{line.seq}</span>
                <span className="hq-log-stream">{formatUnknown(line.stream)}</span>
                <span className="hq-log-text">{line.text}</span>
              </div>
            )}
          />
        )}

        {gap === null &&
          !snapshot.complete &&
          nextAfterSeq !== null &&
          onResume !== undefined && (
            <button
              type="button"
              className="hq-wb-btn"
              data-testid="logs-load-more"
              onClick={() => onResume(nextAfterSeq)}
            >
              续读（afterSeq={nextAfterSeq}）
            </button>
          )}
      </section>
    </div>
  );
}

export default function VirtualizedLogsSection({
  sessionId = null,
}: {
  readonly sessionId?: string | null;
}) {
  const [afterSeq, setAfterSeq] = useState<number | null>(null);
  const logs = useLogsViewState(sessionId, afterSeq);
  return (
    <VirtualizedLogsView
      sessionId={sessionId}
      state={logs.state}
      onResume={setAfterSeq}
      onRetry={logs.retry}
    />
  );
}
