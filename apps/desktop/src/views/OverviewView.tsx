import { StatePanel } from "../components/StatePanel";
import type {
  DesktopSkeletonStatus,
  IpcErrorPresentation,
  PaOperatingViewDto,
  PaOutcomeProgressDto,
} from "../ipc";
import { gateOnHost, type ViewState } from "./data/state";
import { formatUnknown } from "./format";
import {
  useAdHubQuery,
  useDbStatusQuery,
  useHostConnection,
  usePaBriefQuery,
  usePaOperatingViewQuery,
  usePaOutcomeProgressQuery,
  usePaProjectsQuery,
} from "./hooks/useRegisteredSources";
import { OperatingHomeCard } from "./OperatingPanels";
import { OutcomeProgressCard } from "./OutcomeProgressView";

export interface ReachabilityItem {
  readonly key: string;
  readonly label: string;
  readonly status: string;
}

export interface RecentErrorEntry {
  readonly source: string;
  readonly presentation: IpcErrorPresentation;
}

export interface OverviewViewProps {
  readonly hostState: ViewState<DesktopSkeletonStatus>;
  readonly reachability: readonly ReachabilityItem[];
  readonly recentErrors: readonly RecentErrorEntry[];
  readonly offline: boolean;
  readonly onRetryHost?: () => void;
  readonly onRetryErrors?: () => void;
  readonly operatingState?: ViewState<PaOperatingViewDto>;
  readonly onRetryOperating?: () => void;
  readonly outcomeState?: ViewState<PaOutcomeProgressDto>;
  readonly onRetryOutcome?: () => void;
}

export function OverviewView({
  hostState,
  reachability,
  recentErrors,
  offline,
  onRetryHost,
  onRetryErrors,
  operatingState,
  onRetryOperating,
  outcomeState,
  onRetryOutcome,
}: OverviewViewProps) {
  return (
    <div className="hq-view" data-testid="overview-view">
      {offline ? (
        <div
          className="hq-view-banner hq-view-banner-offline"
          role="status"
          data-testid="overview-offline-banner"
        >
          只读离线模式：未连接 Tauri 宿主 IPC；外部状态如实显示为 unavailable / unknown，不使用兜底数据。
        </div>
      ) : recentErrors.length > 0 ? (
        <div className="hq-view-banner" role="status" data-testid="overview-degraded-banner">
          降级只读：{recentErrors.length} 个只读来源不可用或阻断，详见下方最近错误。
        </div>
      ) : null}

      {operatingState !== undefined && (
        <OperatingHomeCard state={operatingState} onRetry={onRetryOperating} />
      )}

      {outcomeState !== undefined && (
        <OutcomeProgressCard
          state={outcomeState}
          onRetry={onRetryOutcome}
          testId="overview-outcome-progress"
        />
      )}

      <section className="hq-wb-card" data-testid="overview-host-card">
        <h3 className="hq-wb-card-title">宿主状态</h3>
        {hostState.status === "ok" ? (
          <dl className="hq-wb-kv" data-testid="overview-host-facts">
            <div>
              <dt>应用</dt>
              <dd>{formatUnknown(hostState.data.appName)}</dd>
            </div>
            <div>
              <dt>版本</dt>
              <dd>{formatUnknown(hostState.data.version)}</dd>
            </div>
            <div>
              <dt>阶段</dt>
              <dd>{formatUnknown(hostState.data.stage)}</dd>
            </div>
            <div>
              <dt>单轨模式</dt>
              <dd>{formatUnknown(hostState.data.transportMode)}</dd>
            </div>
          </dl>
        ) : (
          <StatePanel testId="overview-host-state" state={hostState} onRetry={onRetryHost} />
        )}
      </section>

      <section className="hq-wb-card" data-testid="overview-reachability-card">
        <h3 className="hq-wb-card-title">SF / PA 可达性摘要</h3>
        <dl className="hq-wb-kv" data-testid="overview-reachability">
          {reachability.map((item) => (
            <div key={item.key} data-testid={`overview-reach-${item.key}`}>
              <dt>{item.label}</dt>
              <dd>{item.status}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="hq-wb-card" data-testid="overview-errors-card">
        <h3 className="hq-wb-card-title">最近错误</h3>
        {recentErrors.length === 0 ? (
          <p className="hq-wb-muted" data-testid="overview-errors-empty">
            {offline ? "离线模式下不读取宿主错误。" : "当前无活动错误。"}
          </p>
        ) : (
          <ul className="hq-view-list" data-testid="overview-errors">
            {recentErrors.map((entry) => (
              <li key={`${entry.source}:${entry.presentation.code}`} data-testid={`overview-error-${entry.source}`}>
                <strong>{entry.source}</strong>：{entry.presentation.title}（
                <code>{entry.presentation.code}</code>，分类：{entry.presentation.kind}）—{" "}
                {entry.presentation.detail}
              </li>
            ))}
          </ul>
        )}
        {onRetryErrors !== undefined &&
          recentErrors.some((entry) => entry.presentation.allowsManualRetry) && (
            <button
              type="button"
              className="hq-wb-btn"
              onClick={onRetryErrors}
              data-testid="overview-retry-errors"
            >
              重试只读来源
            </button>
          )}
      </section>
    </div>
  );
}

export default function OverviewSection() {
  const host = useHostConnection();
  const paBriefQuery = usePaBriefQuery(host.connected);
  const paOperatingQuery = usePaOperatingViewQuery(host.connected);
  const paOutcomeQuery = usePaOutcomeProgressQuery(host.connected);
  const paProjectsQuery = usePaProjectsQuery(host.connected);
  const adHubQuery = useAdHubQuery(host.connected);
  const dbQuery = useDbStatusQuery(host.connected);

  const hostState = host.state;
  const hostData = hostState.status === "ok" ? hostState.data : null;
  const reachability: readonly ReachabilityItem[] = [
    { key: "sf", label: "SF Daemon", status: formatUnknown(hostData?.sfStatus) },
    { key: "pa", label: "PA CLI", status: formatUnknown(hostData?.paStatus) },
    { key: "ad-hub", label: "AetherDesk Hub", status: formatUnknown(hostData?.adHubStatus) },
    { key: "routing", label: "AsterGate / Orca", status: formatUnknown(hostData?.routingObserverStatus) },
  ];

  const paBriefState = gateOnHost(hostState, paBriefQuery);
  const paOperatingState = gateOnHost(hostState, paOperatingQuery);
  const paOutcomeState = gateOnHost(hostState, paOutcomeQuery);
  const paProjectsState = gateOnHost(hostState, paProjectsQuery);
  const adHubState = gateOnHost(hostState, adHubQuery);
  const dbState = gateOnHost(hostState, dbQuery);

  const recentErrors: RecentErrorEntry[] = [];
  if (hostState.status === "error") {
    recentErrors.push({ source: "宿主状态", presentation: hostState.presentation });
  }
  const collect = (source: string, state: ViewState<unknown>) => {
    if (state.status === "error") {
      recentErrors.push({ source, presentation: state.presentation });
    }
  };
  collect("PA brief", paBriefState);
  collect("PA 经营首页与目标树", paOperatingState);
  collect("PA 按结果看进度", paOutcomeState);
  collect("PA 项目目录", paProjectsState);
  collect("AetherDesk Hub", adHubState);
  collect("desktop.sqlite", dbState);

  return (
    <OverviewView
      hostState={hostState}
      reachability={reachability}
      recentErrors={recentErrors}
      offline={host.offline}
      onRetryHost={() => void host.query.refetch()}
      onRetryErrors={() => {
        void host.query.refetch();
        void paBriefQuery.refetch();
        void paOperatingQuery.refetch();
        void paOutcomeQuery.refetch();
        void paProjectsQuery.refetch();
        void adHubQuery.refetch();
        void dbQuery.refetch();
      }}
      operatingState={paOperatingState}
      onRetryOperating={() => void paOperatingQuery.refetch()}
      outcomeState={paOutcomeState}
      onRetryOutcome={() => void paOutcomeQuery.refetch()}
    />
  );
}
