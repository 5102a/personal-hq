import { StatePanel } from "../components/StatePanel";
import {
  HOST_ERROR_CODES,
  presentIpcError,
  type AdHubSummaryDto,
  type DesktopDbStatus,
  type DesktopSkeletonStatus,
  type IpcErrorPresentation,
} from "../ipc";
import { gateOnHost, type ViewState } from "./data/state";
import { formatUnknown } from "./format";
import type { RecentErrorEntry } from "./OverviewView";
import {
  useAdHubQuery,
  useDbStatusQuery,
  useHostConnection,
  usePaBriefQuery,
  usePaProjectsQuery,
} from "./hooks/useRegisteredSources";

export interface HealthDependency {
  readonly key: string;
  readonly label: string;
  readonly status: string;
}

export interface HealthCheckViewProps {
  readonly hostState: ViewState<DesktopSkeletonStatus>;
  readonly dependencies: readonly HealthDependency[];
  readonly adHubState: ViewState<AdHubSummaryDto>;
  readonly dbState: ViewState<DesktopDbStatus>;
  readonly activeErrors: readonly RecentErrorEntry[];
  readonly onRetryHost?: () => void;
  readonly onRetryAdHub?: () => void;
  readonly onRetryDb?: () => void;
}

const ERROR_CATALOG: readonly IpcErrorPresentation[] = HOST_ERROR_CODES.map((code) =>
  presentIpcError({
    code,
    cliCode: null,
    detectedNode: null,
    foundVersion: null,
    supportedVersion: null,
    rawMessage: null,
    opaque: false,
  }),
);

export function HealthCheckView({
  hostState,
  dependencies,
  adHubState,
  dbState,
  activeErrors,
  onRetryHost,
  onRetryAdHub,
  onRetryDb,
}: HealthCheckViewProps) {
  return (
    <div className="hq-view" data-testid="health-check-view">
      <section className="hq-wb-card" data-testid="health-host-card">
        <h3 className="hq-wb-card-title">宿主状态</h3>
        {hostState.status === "ok" ? (
          <dl className="hq-wb-kv" data-testid="health-host-facts">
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
            <div>
              <dt>托盘托管</dt>
              <dd>{hostState.data.trayConfigured ? "已注册（运行时未验证）" : "unknown"}</dd>
            </div>
            <div>
              <dt>CSP 策略</dt>
              <dd>{hostState.data.cspConfigured ? "已配置（运行时未验证）" : "unknown"}</dd>
            </div>
          </dl>
        ) : (
          <StatePanel testId="health-host-state" state={hostState} onRetry={onRetryHost} />
        )}
      </section>

      <section className="hq-wb-card" data-testid="health-dependencies-card">
        <h3 className="hq-wb-card-title">依赖可达性</h3>
        <dl className="hq-wb-kv" data-testid="health-dependencies">
          {dependencies.map((item) => (
            <div key={item.key} data-testid={`health-dependency-${item.key}`}>
              <dt>{item.label}</dt>
              <dd>{item.status}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="hq-wb-card" data-testid="health-ad-hub-card">
        <h3 className="hq-wb-card-title">AetherDesk Hub 探测</h3>
        {adHubState.status === "ok" ? (
          <dl className="hq-wb-kv" data-testid="health-ad-hub-facts">
            <div>
              <dt>baseUrl</dt>
              <dd>{formatUnknown(adHubState.data.baseUrl)}</dd>
            </div>
            <div>
              <dt>endpointId</dt>
              <dd>{formatUnknown(adHubState.data.endpointId)}</dd>
            </div>
            <div>
              <dt>schemaVersion</dt>
              <dd>{formatUnknown(adHubState.data.schemaVersion)}</dd>
            </div>
            <div>
              <dt>凭据存在</dt>
              <dd>{adHubState.data.tokenPresent ? "true（仅布尔，不含凭据内容）" : "false"}</dd>
            </div>
          </dl>
        ) : (
          <StatePanel testId="health-ad-hub-state" state={adHubState} onRetry={onRetryAdHub} />
        )}
      </section>

      <section className="hq-wb-card" data-testid="health-db-card">
        <h3 className="hq-wb-card-title">desktop.sqlite 只读状态</h3>
        {dbState.status === "ok" ? (
          <dl className="hq-wb-kv" data-testid="health-db-facts">
            <div>
              <dt>user_version</dt>
              <dd>{formatUnknown(dbState.data.userVersion)}</dd>
            </div>
            <div>
              <dt>本端支持版本</dt>
              <dd>{formatUnknown(dbState.data.supportedSchemaVersion)}</dd>
            </div>
          </dl>
        ) : (
          <StatePanel testId="health-db-state" state={dbState} onRetry={onRetryDb} />
        )}
      </section>

      <section className="hq-wb-card" data-testid="health-errors-card">
        <h3 className="hq-wb-card-title">错误码说明</h3>
        {activeErrors.length === 0 ? (
          <p className="hq-wb-muted" data-testid="health-errors-empty">
            当前无活动错误。
          </p>
        ) : (
          <ul className="hq-view-list" data-testid="health-active-errors">
            {activeErrors.map((entry) => (
              <li key={`${entry.source}:${entry.presentation.code}`} data-testid={`health-active-error-${entry.source}`}>
                <strong>{entry.source}</strong>：{entry.presentation.title}（
                <code>{entry.presentation.code}</code>，分类：{entry.presentation.kind}）—{" "}
                {entry.presentation.detail}
              </li>
            ))}
          </ul>
        )}
        <p className="hq-wb-muted">宿主错误码目录（来自 errors.ts，只读）：</p>
        <ul className="hq-view-list" data-testid="health-error-catalog">
          {ERROR_CATALOG.map((entry) => (
            <li key={entry.code} data-testid={`health-error-code-${entry.code}`}>
              <code>{entry.code}</code> · {entry.kind} · {entry.title}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

export default function HealthCheckSection() {
  const host = useHostConnection();
  const adHubQuery = useAdHubQuery(host.connected);
  const dbQuery = useDbStatusQuery(host.connected);
  const paBriefQuery = usePaBriefQuery(host.connected);
  const paProjectsQuery = usePaProjectsQuery(host.connected);

  const hostState = host.state;
  const hostData = hostState.status === "ok" ? hostState.data : null;
  const dependencies: readonly HealthDependency[] = [
    { key: "sf", label: "SF Daemon", status: formatUnknown(hostData?.sfStatus) },
    { key: "pa", label: "PA CLI", status: formatUnknown(hostData?.paStatus) },
    { key: "ad-hub", label: "AetherDesk Hub", status: formatUnknown(hostData?.adHubStatus) },
    { key: "routing", label: "AsterGate / Orca", status: formatUnknown(hostData?.routingObserverStatus) },
  ];

  const adHubState = gateOnHost(hostState, adHubQuery);
  const dbState = gateOnHost(hostState, dbQuery);
  const paBriefState = gateOnHost(hostState, paBriefQuery);
  const paProjectsState = gateOnHost(hostState, paProjectsQuery);

  const activeErrors: RecentErrorEntry[] = [];
  if (hostState.status === "error") {
    activeErrors.push({ source: "宿主状态", presentation: hostState.presentation });
  }
  const collect = (source: string, state: ViewState<unknown>) => {
    if (state.status === "error") {
      activeErrors.push({ source, presentation: state.presentation });
    }
  };
  collect("PA brief", paBriefState);
  collect("PA 项目目录", paProjectsState);
  collect("AetherDesk Hub", adHubState);
  collect("desktop.sqlite", dbState);

  return (
    <HealthCheckView
      hostState={hostState}
      dependencies={dependencies}
      adHubState={adHubState}
      dbState={dbState}
      activeErrors={activeErrors}
      onRetryHost={() => void host.query.refetch()}
      onRetryAdHub={() => void adHubQuery.refetch()}
      onRetryDb={() => void dbQuery.refetch()}
    />
  );
}
