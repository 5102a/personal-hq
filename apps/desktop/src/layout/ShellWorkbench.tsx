import { useEffect, useMemo } from "react";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import {
  adProbeHub,
  describeIpcError,
  desktopAppQuit,
  desktopGetDbStatus,
  desktopGetStatus,
  desktopWindowHide,
  paGetBrief,
  paGetProjects,
  paGetSyncStatus,
  type AdHubSummaryDto,
  type DesktopDbStatus,
  type DesktopSkeletonStatus,
  type PaBriefDto,
  type PaProjectsDto,
} from "../ipc";
import { RENDERER_ERROR_CODES } from "../ipc/errors";
import { clearScopedProjectCaches, isolateProjectScope } from "../store/queryClient";
import { globalQueryKey } from "../store/queryKeys";
import { selectedScopeOf, useWorkbenchStore } from "../store/workbenchStore";
import { NAV_SECTIONS, findNavSection } from "./navSections";
import { NotificationDrawer } from "./NotificationDrawer";
import {
  deriveNotifications,
  filterNotificationsForScope,
  scopeKeyOf,
} from "./notifications";
import { SourceCard, type Fact, type SourceState } from "./SourceCard";
import { DegradedBanner, OfflineBanner, type DegradedEntry } from "./StatusBanners";
import ViewRouter from "../views/ViewRouter";
import "./shell.css";

/**
 * Reads one query into a card state. Gated queries stay `idle` while the host
 * is unavailable instead of reporting a fake loading or error state.
 */
function sourceStateOf<T>(query: UseQueryResult<T>, enabled: boolean): SourceState<T> {
  if (!enabled) {
    return { status: "idle", reason: "宿主未连接：unavailable" };
  }
  if (query.isSuccess) {
    return { status: "ok", data: query.data };
  }
  if (query.isError) {
    return { status: "error", presentation: describeIpcError(query.error) };
  }
  return { status: "loading" };
}

function hostFacts(status: DesktopSkeletonStatus): readonly Fact[] {
  return [
    { label: "应用", value: status.appName },
    { label: "版本", value: status.version },
    { label: "阶段", value: status.stage },
    { label: "单轨模式", value: status.transportMode },
    { label: "SF Daemon", value: status.sfStatus },
    { label: "PA CLI", value: status.paStatus },
    { label: "AetherDesk Hub", value: status.adHubStatus },
    { label: "AsterGate / Orca", value: status.routingObserverStatus },
    { label: "托盘托管", value: status.trayConfigured ? "已注册（运行时未验证）" : "unknown" },
    { label: "CSP 策略", value: status.cspConfigured ? "已配置（运行时未验证）" : "unknown" },
  ];
}

function paBriefFacts(brief: PaBriefDto): readonly Fact[] {
  const unknownLeases = brief.tasks.filter((task) => task.lease.state !== "known").length;
  return [
    { label: "sequence", value: String(brief.sequence) },
    { label: "目标数", value: String(brief.goals.length) },
    { label: "决策数", value: String(brief.decisions.length) },
    { label: "任务数", value: String(brief.tasks.length) },
    { label: "租约 unknown 的任务", value: String(unknownLeases) },
  ];
}

function paProjectsFacts(projects: PaProjectsDto): readonly Fact[] {
  return [{ label: "项目数", value: String(projects.projects.length) }];
}

function adHubFacts(summary: AdHubSummaryDto): readonly Fact[] {
  return [
    { label: "baseUrl", value: summary.baseUrl },
    { label: "endpointId", value: summary.endpointId },
    { label: "schemaVersion", value: String(summary.schemaVersion) },
    { label: "凭据存在", value: summary.tokenPresent ? "true（仅布尔，不含凭据内容）" : "false" },
  ];
}

function desktopDbFacts(status: DesktopDbStatus): readonly Fact[] {
  return [
    { label: "user_version", value: String(status.userVersion) },
    { label: "本端支持版本", value: String(status.supportedSchemaVersion) },
  ];
}

/**
 * Three-column shell workbench (global nav / content / inspector) over the
 * typed IPC contract and the project-isolated query cache.
 *
 * The content column renders the M1-06 read-only views through `ViewRouter`.
 * Views backed by unimplemented SF proxies report unavailable honestly instead
 * of inventing data; registered IPC sources are shared through the query cache.
 */
export default function ShellWorkbench() {
  const queryClient = useQueryClient();
  const activeSection = useWorkbenchStore((state) => state.activeSection);
  const setActiveSection = useWorkbenchStore((state) => state.setActiveSection);
  const selectedFactoryId = useWorkbenchStore((state) => state.selectedFactoryId);
  const selectedProjectId = useWorkbenchStore((state) => state.selectedProjectId);
  const selectProject = useWorkbenchStore((state) => state.selectProject);
  const clearProject = useWorkbenchStore((state) => state.clearProject);
  const sidebarCollapsed = useWorkbenchStore((state) => state.sidebarCollapsed);
  const toggleSidebar = useWorkbenchStore((state) => state.toggleSidebar);
  const inspectorOpen = useWorkbenchStore((state) => state.inspectorOpen);
  const toggleInspector = useWorkbenchStore((state) => state.toggleInspector);
  const notificationsOpen = useWorkbenchStore((state) => state.notificationsOpen);
  const toggleNotifications = useWorkbenchStore((state) => state.toggleNotifications);
  const closeNotifications = useWorkbenchStore((state) => state.closeNotifications);

  const hostQuery = useQuery({
    queryKey: globalQueryKey("desktop-status"),
    queryFn: desktopGetStatus,
  });
  const hostConnected = hostQuery.isSuccess;
  const hostState = sourceStateOf(hostQuery, true);
  const offline =
    hostState.status === "error" &&
    hostState.presentation.code === RENDERER_ERROR_CODES.hostUnavailable;

  const paBriefQuery = useQuery({
    queryKey: globalQueryKey("pa-brief"),
    queryFn: paGetBrief,
    enabled: hostConnected,
  });
  const paProjectsQuery = useQuery({
    queryKey: globalQueryKey("pa-projects"),
    queryFn: paGetProjects,
    enabled: hostConnected,
  });
  const adHubQuery = useQuery({
    queryKey: globalQueryKey("ad-hub"),
    queryFn: adProbeHub,
    enabled: hostConnected,
  });
  const dbStatusQuery = useQuery({
    queryKey: globalQueryKey("desktop-db-status"),
    queryFn: desktopGetDbStatus,
    enabled: hostConnected,
  });
  // M2-04: the sync snapshot is only fetched once the drawer is opened (the
  // PA reconciliation view fetches it on its own when mounted).
  const paSyncQuery = useQuery({
    queryKey: globalQueryKey("pa-sync-status"),
    queryFn: paGetSyncStatus,
    enabled: hostConnected && notificationsOpen,
  });

  const hideMutation = useMutation({ mutationFn: desktopWindowHide });
  const quitMutation = useMutation({ mutationFn: desktopAppQuit });

  const selectedScope = useMemo(
    () => selectedScopeOf({ selectedFactoryId, selectedProjectId }),
    [selectedFactoryId, selectedProjectId],
  );

  useEffect(() => {
    if (selectedScope === null) {
      // Clearing the selection must not leave project snapshots behind.
      clearScopedProjectCaches(queryClient);
      return;
    }
    isolateProjectScope(queryClient, selectedScope);
  }, [queryClient, selectedScope]);

  const paBriefState = sourceStateOf(paBriefQuery, hostConnected);
  const paProjectsState = sourceStateOf(paProjectsQuery, hostConnected);
  const adHubState = sourceStateOf(adHubQuery, hostConnected);
  const dbStatusState = sourceStateOf(dbStatusQuery, hostConnected);
  const paSyncState = sourceStateOf(paSyncQuery, hostConnected);

  const notifications = useMemo(
    () =>
      deriveNotifications({
        hostState,
        paBriefState,
        paProjectsState,
        paSyncState,
        selectedScope,
      }),
    [hostState, paBriefState, paProjectsState, paSyncState, selectedScope],
  );
  const visibleNotifications = useMemo(
    () => filterNotificationsForScope(notifications, selectedScope),
    [notifications, selectedScope],
  );
  const scopeKey = scopeKeyOf(selectedScope);
  const scopeLabel =
    selectedScope === null
      ? "全局作用域（未选择项目）"
      : `${selectedScope.factoryId}/${selectedScope.projectId}`;
  const notificationLoading =
    hostState.status === "loading" ||
    (hostConnected &&
      (paBriefState.status === "loading" ||
        paProjectsState.status === "loading" ||
        paSyncState.status === "loading"));

  const degradedEntries: DegradedEntry[] = [];
  if (hostState.status === "error" && !offline) {
    degradedEntries.push({ source: "宿主状态", presentation: hostState.presentation });
  }
  if (paBriefState.status === "error") {
    degradedEntries.push({ source: "PA brief", presentation: paBriefState.presentation });
  }
  if (paProjectsState.status === "error") {
    degradedEntries.push({ source: "PA 项目目录", presentation: paProjectsState.presentation });
  }
  if (adHubState.status === "error") {
    degradedEntries.push({ source: "AetherDesk Hub", presentation: adHubState.presentation });
  }
  if (dbStatusState.status === "error") {
    degradedEntries.push({ source: "desktop.sqlite", presentation: dbStatusState.presentation });
  }
  if (paSyncState.status === "error") {
    degradedEntries.push({ source: "PA 同步对账", presentation: paSyncState.presentation });
  }

  const lifecycleError = hideMutation.error ?? quitMutation.error;
  const lifecyclePresentation = lifecycleError === null ? null : describeIpcError(lifecycleError);

  const section = findNavSection(activeSection);
  const projects = paProjectsState.status === "ok" ? paProjectsState.data.projects : null;
  const trayAvailable = hostState.status === "ok" && hostState.data.trayConfigured;

  return (
    <div className="hq-wb-shell" data-testid="workbench-shell">
      <header className="hq-wb-topbar">
        <div className="hq-wb-brand">
          <span className="hq-wb-brand-title">
            {hostState.status === "ok" ? hostState.data.appName : "Personal HQ"}
          </span>
          <span className="hq-wb-badge" data-testid="app-version">
            {hostState.status === "ok" ? `v${hostState.data.version}` : "unknown"}
          </span>
          <span className="hq-wb-badge hq-wb-badge-muted" data-testid="app-stage">
            {hostState.status === "ok" ? hostState.data.stage : "unknown"}
          </span>
        </div>
        <div className="hq-wb-topbar-status">
          <span className="hq-wb-pill" data-testid="host-status">
            宿主: {hostConnected ? "tauri-ipc" : "unavailable"}
          </span>
          <button
            type="button"
            className={`hq-wb-btn hq-wb-notifications-toggle${
              notificationsOpen ? " is-active" : ""
            }`}
            onClick={toggleNotifications}
            aria-expanded={notificationsOpen}
            aria-controls="notification-drawer"
            data-testid="notifications-toggle"
          >
            通知
            {visibleNotifications.length > 0 ? ` (${visibleNotifications.length})` : ""}
          </button>
          <button
            type="button"
            className="hq-wb-btn"
            onClick={() => hideMutation.mutate()}
            disabled={!hostConnected || !trayAvailable}
            data-testid="hide-to-tray"
          >
            隐藏到托盘
          </button>
          <button
            type="button"
            className="hq-wb-btn hq-wb-btn-danger"
            onClick={() => quitMutation.mutate()}
            disabled={!hostConnected}
            data-testid="quit-app"
          >
            退出
          </button>
        </div>
      </header>

      {notificationsOpen && (
        <NotificationDrawer
          notifications={visibleNotifications}
          scopeLabel={scopeLabel}
          scopeKey={scopeKey}
          loading={notificationLoading}
          offline={offline}
          onClose={closeNotifications}
          onRetry={() => {
            void hostQuery.refetch();
            if (hostConnected) {
              void paBriefQuery.refetch();
              void paProjectsQuery.refetch();
              void paSyncQuery.refetch();
            }
          }}
        />
      )}

      {lifecyclePresentation !== null && (
        <p className="hq-wb-action-error" role="alert" data-testid="lifecycle-error">
          {lifecyclePresentation.title}（{lifecyclePresentation.code}）
        </p>
      )}

      {offline && (
        <OfflineBanner onRetry={() => void hostQuery.refetch()} retrying={hostQuery.isFetching} />
      )}
      <DegradedBanner entries={degradedEntries} />

      <main className="hq-wb-columns">
        <nav
          className={`hq-wb-sidebar${sidebarCollapsed ? " is-collapsed" : ""}`}
          aria-label="主导航"
          data-testid="workbench-nav"
        >
          <button
            type="button"
            className="hq-wb-btn"
            onClick={toggleSidebar}
            aria-expanded={!sidebarCollapsed}
            data-testid="toggle-sidebar"
          >
            {sidebarCollapsed ? "展开导航" : "折叠导航"}
          </button>
          {!sidebarCollapsed && (
            <>
              <div className="hq-wb-panel-title">工作台导航</div>
              <ul className="hq-wb-nav-list">
                {NAV_SECTIONS.map((item) => {
                  const active = item.id === section.id;
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        className={`hq-wb-nav-item${active ? " is-active" : ""}`}
                        aria-current={active ? "page" : undefined}
                        onClick={() => setActiveSection(item.id)}
                      >
                        <span>{item.label}</span>
                        <span className="hq-wb-nav-stage">{item.plannedStage}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>

              <div className="hq-wb-panel-title">项目作用域</div>
              {projects === null ? (
                <p className="hq-wb-muted" data-testid="scope-unavailable">
                  项目目录 unavailable
                  {paProjectsState.status === "error"
                    ? `（${paProjectsState.presentation.code}）`
                    : ""}
                </p>
              ) : projects.length === 0 ? (
                <p className="hq-wb-muted" data-testid="scope-empty">
                  项目目录为空。
                </p>
              ) : (
                <ul className="hq-wb-scope-list" data-testid="scope-list">
                  {projects.map((project) => {
                    const active =
                      project.factoryId === selectedFactoryId && project.id === selectedProjectId;
                    return (
                      <li key={`${project.factoryId}/${project.id}`}>
                        <button
                          type="button"
                          className={`hq-wb-scope-item${active ? " is-active" : ""}`}
                          aria-pressed={active}
                          onClick={() => selectProject(project.factoryId, project.id)}
                        >
                          <span>{project.id}</span>
                          <span className="hq-wb-scope-factory">{project.factoryId}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
              {selectedScope !== null && (
                <button
                  type="button"
                  className="hq-wb-btn"
                  onClick={clearProject}
                  data-testid="scope-clear"
                >
                  清除项目作用域
                </button>
              )}
            </>
          )}
        </nav>

        <section className="hq-wb-content" aria-label="模块内容" data-testid="workbench-content">
          <div className="hq-wb-panel-title">{section.label}</div>
          <div className="hq-wb-card">
            <h3>当前查询作用域</h3>
            {selectedScope === null ? (
              <p className="hq-wb-muted" data-testid="scope-summary">
                未选择项目（全局作用域）。
              </p>
            ) : (
              <dl className="hq-wb-kv" data-testid="scope-summary">
                <div>
                  <dt>factoryId</dt>
                  <dd>{selectedScope.factoryId}</dd>
                </div>
                <div>
                  <dt>projectId</dt>
                  <dd>{selectedScope.projectId}</dd>
                </div>
              </dl>
            )}
          </div>
          <ViewRouter section={section.id} />
        </section>

        <aside
          className={`hq-wb-inspector${inspectorOpen ? "" : " is-collapsed"}`}
          aria-label="只读数据源检查器"
          data-testid="workbench-inspector"
        >
          <button
            type="button"
            className="hq-wb-btn"
            onClick={toggleInspector}
            aria-expanded={inspectorOpen}
            data-testid="toggle-inspector"
          >
            {inspectorOpen ? "折叠检查器" : "展开检查器"}
          </button>
          {inspectorOpen && (
            <>
              <div className="hq-wb-panel-title">只读数据源</div>
              <SourceCard
                label="宿主状态"
                testId="source-host"
                state={hostState}
                renderFacts={hostFacts}
                onRetry={() => void hostQuery.refetch()}
              />
              <SourceCard
                label="PA brief"
                testId="source-pa-brief"
                state={paBriefState}
                renderFacts={paBriefFacts}
                onRetry={() => void paBriefQuery.refetch()}
              />
              <SourceCard
                label="PA 项目目录"
                testId="source-pa-projects"
                state={paProjectsState}
                renderFacts={paProjectsFacts}
                onRetry={() => void paProjectsQuery.refetch()}
              />
              <SourceCard
                label="AetherDesk Hub"
                testId="source-ad-hub"
                state={adHubState}
                renderFacts={adHubFacts}
                onRetry={() => void adHubQuery.refetch()}
              />
              <SourceCard
                label="desktop.sqlite"
                testId="source-desktop-db"
                state={dbStatusState}
                renderFacts={desktopDbFacts}
                onRetry={() => void dbStatusQuery.refetch()}
              />
            </>
          )}
        </aside>
      </main>
    </div>
  );
}
