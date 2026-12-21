import type { PaBriefDto, PaProjectsDto, PaSyncStatusDto } from "../ipc";
import type { ScopeSelector } from "../store/queryKeys";
import {
  describeSyncGap,
  readSyncSnapshot,
  syncTaskStatusLabel,
  type SyncSnapshotView,
} from "../views/paSyncModel";
import type { SourceState } from "./SourceCard";

/** `global` or `${factoryId}/${projectId}`. Project-scoped items never leak. */
export type NotificationScope = string;

export type NotificationSeverity = "error" | "warning" | "info";

export interface WorkbenchNotification {
  readonly id: string;
  readonly severity: NotificationSeverity;
  readonly title: string;
  readonly detail: string;
  readonly scope: NotificationScope;
}

export interface NotificationInputs {
  readonly hostState: SourceState<unknown>;
  readonly paBriefState: SourceState<PaBriefDto>;
  readonly paProjectsState: SourceState<PaProjectsDto>;
  readonly paSyncState: SourceState<PaSyncStatusDto>;
  readonly selectedScope: ScopeSelector | null;
}

export function scopeKeyOf(scope: ScopeSelector | null): string | null {
  return scope === null ? null : `${scope.factoryId}/${scope.projectId}`;
}

function countOf(value: number | null): string {
  return value === null ? "unknown" : String(value);
}

/**
 * Keeps global dataset notifications plus items scoped to the current project.
 * With no project selected only global items are visible: nothing from a
 * previously selected project survives a scope switch or a cleared scope.
 */
export function filterNotificationsForScope(
  notifications: readonly WorkbenchNotification[],
  scope: ScopeSelector | null,
): readonly WorkbenchNotification[] {
  const key = scopeKeyOf(scope);
  return notifications.filter(
    (item) => item.scope === "global" || (key !== null && item.scope === key),
  );
}

function errorNotification(
  id: string,
  title: string,
  source: SourceState<unknown>,
): WorkbenchNotification | null {
  if (source.status !== "error") {
    return null;
  }
  return {
    id,
    severity: "error",
    title,
    detail: `${source.presentation.title}（${source.presentation.code}）`,
    scope: "global",
  };
}

function syncNotifications(
  snapshot: SyncSnapshotView,
): readonly WorkbenchNotification[] {
  const items: WorkbenchNotification[] = [];

  for (const issue of snapshot.integrityIssues) {
    items.push({
      id: `pa-sync-integrity:${issue}`,
      severity: "warning",
      title: "PA 同步快照字段缺失或格式异常",
      detail: `字段异常：${issue}（按 unknown 处理，不推断健康状态）`,
      scope: "global",
    });
  }

  for (const gap of snapshot.gaps) {
    items.push({
      id: `pa-sync-gap:${gap}`,
      severity: "warning",
      title: "PA 历史证据缺口",
      detail: describeSyncGap(gap),
      scope: "global",
    });
  }

  const hasWindowGap =
    snapshot.gaps.includes("history_window_truncated") ||
    snapshot.gaps.includes("brief_history_diverged") ||
    snapshot.gaps.includes("history_tail_incomplete");
  if (snapshot.historyWindowComplete === false && !hasWindowGap) {
    items.push({
      id: "pa-sync-window-incomplete",
      severity: "warning",
      title: "PA 历史窗口不完整",
      detail: "history 窗口未完整覆盖到 brief.sequence；缺失租约按 unknown 处理。",
      scope: "global",
    });
  }

  if (snapshot.briefStale === true) {
    items.push({
      id: "pa-sync-brief-stale",
      severity: "warning",
      title: "PA brief 相对 history 过期",
      detail: "history 出现晚于 brief.sequence 的条目；租约一律按 unknown 处理。",
      scope: "global",
    });
  }

  if (snapshot.integrityIssues.length === 0) {
    const actual = { reconciled: 0, pending: 0, unknown: 0, failed: 0 };
    for (const task of snapshot.tasks) {
      actual[task.reconciliation] += 1;
    }
    const declared = snapshot.counts;
    if (
      declared.reconciled !== actual.reconciled ||
      declared.pending !== actual.pending ||
      declared.unknown !== actual.unknown ||
      declared.failed !== actual.failed
    ) {
      items.push({
        id: "pa-sync-count-mismatch",
        severity: "warning",
        title: "PA 同步计数与任务列表不一致",
        detail:
          `宿主计数 reconciled=${countOf(declared.reconciled)} / pending=${countOf(declared.pending)} / ` +
          `unknown=${countOf(declared.unknown)} / failed=${countOf(declared.failed)}；` +
          `按任务列表复算为 reconciled=${actual.reconciled} / pending=${actual.pending} / ` +
          `unknown=${actual.unknown} / failed=${actual.failed}（不采信不一致计数）`,
        scope: "global",
      });
    }
  }

  snapshot.tasks.forEach((task, index) => {
    const hasScope =
      task.delegationFactoryId !== null && task.delegationProjectId !== null;
    const scope: NotificationScope = hasScope
      ? `${task.delegationFactoryId}/${task.delegationProjectId}`
      : "global";
    const unattributed = hasScope ? "" : "（未归属项目作用域）";
    const statusLabel = syncTaskStatusLabel(task.status);
    const statusDetail = statusLabel === null
      ? `status=${task.status ?? "unknown"}`
      : `status=${task.status ?? "unknown"}（${statusLabel}）`;
    if (task.status === "cancel_requested" && task.reconciliation === "pending") {
      items.push({
        id: `pa-sync-task:${task.taskId}:${index}:cancel_requested`,
        severity: "warning",
        title: `任务取消请求中（尚未确认取消）${unattributed}`,
        detail: `${task.taskId} · ${statusDetail} · 原因 ${
          task.reconciliationReason ?? "unknown"
        }`,
        scope,
      });
    } else if (task.reconciliation === "pending") {
      items.push({
        id: `pa-sync-task:${task.taskId}:${index}:pending`,
        severity: "warning",
        title: `任务待对账${unattributed}`,
        detail: `${task.taskId} · status=${task.status ?? "unknown"} · 原因 ${
          task.reconciliationReason ?? "unknown"
        }`,
        scope,
      });
    } else if (task.reconciliation === "unknown") {
      items.push({
        id: `pa-sync-task:${task.taskId}:${index}:unknown`,
        severity: "warning",
        title: `任务对账状态 unknown${unattributed}`,
        detail: `${task.taskId} · 原因 ${task.reconciliationReason ?? "unknown"}（证据不足，不猜测）`,
        scope,
      });
    } else if (task.reconciliation === "failed") {
      const cancelled = task.status === "cancelled";
      items.push({
        id: `pa-sync-task:${task.taskId}:${index}:${cancelled ? "cancelled" : "failed"}`,
        severity: "error",
        title: cancelled
          ? `任务已取消${unattributed}`
          : task.status === "failed"
            ? `任务同步失败${unattributed}`
            : `任务终态失败${unattributed}`,
        detail: `${task.taskId} · ${statusDetail} · 原因 ${
          task.reconciliationReason ?? "unknown"
        }`,
        scope,
      });
    }
  });

  return items;
}

/**
 * Derives the notification list strictly from already-authorized read-only
 * query results. No system Notification API, tray badge or push channel is
 * touched; the drawer is a pure renderer surface.
 */
export function deriveNotifications(
  inputs: NotificationInputs,
): readonly WorkbenchNotification[] {
  const items: WorkbenchNotification[] = [];

  if (inputs.hostState.status === "error") {
    const isOffline =
      inputs.hostState.presentation.code === "RENDERER_HOST_UNAVAILABLE";
    items.push({
      id: `host-error:${inputs.hostState.presentation.code}`,
      severity: "error",
      title: isOffline ? "桌面宿主离线" : "桌面宿主状态错误",
      detail: `${inputs.hostState.presentation.title}（${inputs.hostState.presentation.code}）`,
      scope: "global",
    });
  }

  const brief = errorNotification(
    "pa-brief-error",
    "PA brief 读取失败",
    inputs.paBriefState as SourceState<unknown>,
  );
  if (brief !== null) {
    items.push(brief);
  }
  const projects = errorNotification(
    "pa-projects-error",
    "PA 项目目录读取失败",
    inputs.paProjectsState as SourceState<unknown>,
  );
  if (projects !== null) {
    items.push(projects);
  }
  const sync = errorNotification(
    "pa-sync-error",
    "PA 同步对账状态读取失败",
    inputs.paSyncState as SourceState<unknown>,
  );
  if (sync !== null) {
    items.push(sync);
  }

  if (inputs.paSyncState.status === "ok") {
    const snapshot = readSyncSnapshot(inputs.paSyncState.data);
    items.push(...syncNotifications(snapshot));
  }

  return items;
}
