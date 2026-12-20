import { useState } from "react";
import { StatePanel } from "../components/StatePanel";
import type { ViewState } from "./data/state";
import type { SessionDetail, SessionSummary } from "./data/types";
import { formatUnknown } from "./format";
import { useSelectedScope } from "./hooks/useSelectedScope";
import {
  useSessionDetailViewState,
  useSessionsViewState,
} from "./hooks/useViewData";
import SessionWriteOpsPanel from "./SessionWriteOpsPanel";
import VirtualizedLogsSection from "./VirtualizedLogsView";

export interface SessionDetailViewProps {
  readonly sessionsState: ViewState<readonly SessionSummary[]>;
  readonly selectedSessionId: string | null;
  readonly onSelectSession: (sessionId: string) => void;
  readonly detailState: ViewState<SessionDetail>;
  readonly onRetrySessions?: () => void;
  readonly onRetryDetail?: () => void;
}

interface DetailFact {
  readonly key: string;
  readonly label: string;
  readonly value: string;
}

function detailFacts(detail: SessionDetail): readonly DetailFact[] {
  return [
    { key: "id", label: "会话 ID", value: formatUnknown(detail.id) },
    { key: "title", label: "标题", value: formatUnknown(detail.title) },
    { key: "status", label: "状态", value: formatUnknown(detail.status) },
    { key: "result", label: "结果", value: formatUnknown(detail.result) },
    { key: "progress", label: "6 阶段进度", value: formatUnknown(detail.progressStage) },
    { key: "exit-code", label: "退出码", value: formatUnknown(detail.exitCode) },
    { key: "started-at", label: "开始时间", value: formatUnknown(detail.startedAt) },
    { key: "finished-at", label: "结束时间", value: formatUnknown(detail.finishedAt) },
    { key: "owner", label: "执行体", value: formatUnknown(detail.owner) },
    { key: "model", label: "模型", value: formatUnknown(detail.model) },
    { key: "attempt", label: "尝试次数", value: formatUnknown(detail.attempt) },
    { key: "summary", label: "摘要", value: formatUnknown(detail.summary) },
  ];
}

export function SessionDetailView({
  sessionsState,
  selectedSessionId,
  onSelectSession,
  detailState,
  onRetrySessions,
  onRetryDetail,
}: SessionDetailViewProps) {
  return (
    <div className="hq-view" data-testid="session-detail-view">
      <section className="hq-wb-card" data-testid="sessions-card">
        <h3 className="hq-wb-card-title">会话列表</h3>
        {sessionsState.status === "ok" ? (
          sessionsState.data.length === 0 ? (
            <p className="hq-wb-muted" data-testid="sessions-empty">
              暂无会话记录。
            </p>
          ) : (
            <ul className="hq-view-list" data-testid="sessions-list">
              {sessionsState.data.map((session) => {
                const selected = session.id === selectedSessionId;
                return (
                  <li key={session.id}>
                    <button
                      type="button"
                      className={`hq-wb-btn${selected ? " is-active" : ""}`}
                      aria-pressed={selected}
                      data-testid={`session-option-${session.id}`}
                      onClick={() => onSelectSession(session.id)}
                    >
                      {session.id}
                    </button>
                    <span className="hq-wb-muted">
                      状态={formatUnknown(session.status)} · 进度=
                      {formatUnknown(session.progressStage)} · 结果={formatUnknown(session.result)}
                    </span>
                  </li>
                );
              })}
            </ul>
          )
        ) : (
          <StatePanel testId="sessions-state" state={sessionsState} onRetry={onRetrySessions} />
        )}
      </section>

      <section className="hq-wb-card" data-testid="session-detail-card">
        <h3 className="hq-wb-card-title">会话详情</h3>
        {detailState.status === "ok" ? (
          <dl className="hq-wb-kv" data-testid="session-detail-facts">
            {detailFacts(detailState.data).map((fact) => (
              <div key={fact.key} data-testid={`session-fact-${fact.key}`}>
                <dt>{fact.label}</dt>
                <dd data-testid={`session-fact-value-${fact.key}`}>{fact.value}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <StatePanel testId="session-detail-state" state={detailState} onRetry={onRetryDetail} />
        )}
      </section>
    </div>
  );
}

export default function SessionDetailSection() {
  const scope = useSelectedScope();
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const sessions = useSessionsViewState(scope);
  const sessionsData = sessions.state.status === "ok" ? sessions.state.data : null;
  const effectiveSessionId = selectedSessionId ?? sessionsData?.[0]?.id ?? null;
  const detail = useSessionDetailViewState(effectiveSessionId);
  const detailState: ViewState<SessionDetail> =
    sessions.state.status === "ok" ? detail.state : sessions.state;

  return (
    <>
      <SessionDetailView
        sessionsState={sessions.state}
        selectedSessionId={effectiveSessionId}
        onSelectSession={setSelectedSessionId}
        detailState={detailState}
        onRetrySessions={sessions.retry}
        onRetryDetail={detail.retry}
      />
      <SessionWriteOpsPanel
        sessionId={effectiveSessionId}
        factoryId={scope?.factoryId ?? null}
        projectId={scope?.projectId ?? null}
      />
      <VirtualizedLogsSection key={effectiveSessionId ?? "no-session"} sessionId={effectiveSessionId} />
    </>
  );
}
