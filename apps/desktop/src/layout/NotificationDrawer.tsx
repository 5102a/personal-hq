import { useEffect, useState } from "react";
import type { WorkbenchNotification, NotificationSeverity } from "./notifications";

export interface NotificationDrawerProps {
  readonly notifications: readonly WorkbenchNotification[];
  readonly scopeLabel: string;
  readonly scopeKey: string | null;
  readonly loading: boolean;
  readonly offline: boolean;
  readonly onClose: () => void;
  readonly onRetry?: () => void;
}

const SEVERITY_LABEL: Readonly<Record<NotificationSeverity, string>> = {
  error: "错误",
  warning: "提醒",
  info: "信息",
};

/**
 * Pure renderer-layer notification drawer. It renders derived read-only
 * findings and never registers OS notifications, tray badges or push channels.
 */
export function NotificationDrawer({
  notifications,
  scopeLabel,
  scopeKey,
  loading,
  offline,
  onClose,
  onRetry,
}: NotificationDrawerProps) {
  const [dismissedIds, setDismissedIds] = useState<readonly string[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // Switching or clearing the project scope must drop local UI state so the
  // previous scope's drawer state can never bleed into the next one.
  useEffect(() => {
    setDismissedIds([]);
    setSelectedId(null);
  }, [scopeKey]);

  const visible = notifications.filter((item) => !dismissedIds.includes(item.id));

  return (
    <aside
      className="hq-wb-notification-drawer"
      role="dialog"
      aria-label="通知抽屉"
      data-testid="notification-drawer"
    >
      <header className="hq-wb-notification-head">
        <h3 className="hq-wb-card-title">通知</h3>
        <button
          type="button"
          className="hq-wb-btn"
          onClick={onClose}
          data-testid="notification-drawer-close"
        >
          关闭
        </button>
      </header>
      <p className="hq-wb-muted" data-testid="notification-drawer-scope">
        当前作用域：{scopeLabel}
      </p>
      <p className="hq-wb-muted" data-testid="notification-drawer-note">
        仅由已授权的只读 IPC 查询派生；不注册系统通知或托盘徽标。
      </p>

      {offline ? (
        <div
          className="hq-view-banner hq-view-banner-offline"
          role="status"
          data-testid="notification-drawer-offline"
        >
          <p className="hq-wb-card-title">桌面宿主离线（RENDERER_HOST_UNAVAILABLE）</p>
          <p>通知抽屉保持离线状态，不展示假数据。</p>
          {onRetry !== undefined && (
            <button
              type="button"
              className="hq-wb-btn"
              onClick={onRetry}
              data-testid="notification-drawer-retry"
            >
              重试连接
            </button>
          )}
        </div>
      ) : loading && visible.length === 0 ? (
        <p className="hq-wb-muted" data-testid="notification-drawer-loading">
          加载中…
        </p>
      ) : visible.length === 0 ? (
        <p className="hq-wb-muted" data-testid="notification-drawer-empty">
          暂无通知
        </p>
      ) : (
        <ul className="hq-wb-notification-list" data-testid="notification-list">
          {visible.map((item) => {
            const selected = selectedId === item.id;
            return (
              <li
                key={item.id}
                className={`hq-wb-notification-item is-${item.severity}${
                  selected ? " is-selected" : ""
                }`}
                data-testid={`notification-item-${item.id}`}
              >
                <div className="hq-wb-notification-item-head">
                  <button
                    type="button"
                    className="hq-wb-notification-select"
                    aria-pressed={selected}
                    onClick={() => setSelectedId(selected ? null : item.id)}
                    data-testid={`notification-select-${item.id}`}
                  >
                    <span className="hq-wb-notification-severity">
                      [{SEVERITY_LABEL[item.severity]}]
                    </span>{" "}
                    <span>{item.title}</span>
                  </button>
                  <button
                    type="button"
                    className="hq-wb-btn"
                    aria-label={`忽略通知 ${item.title}`}
                    onClick={() => setDismissedIds((ids) => [...ids, item.id])}
                    data-testid={`notification-dismiss-${item.id}`}
                  >
                    忽略
                  </button>
                </div>
                <p className="hq-wb-muted">{item.detail}</p>
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
}
