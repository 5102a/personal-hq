import { useEffect, useState } from "react";
import {
  getDesktopStatus,
  hideToTray,
  OFFLINE_SKELETON_STATUS,
  quitDesktopApp,
  type DesktopSkeletonStatus,
} from "./ipc/skeleton";

interface NavSection {
  id: string;
  label: string;
  plannedStage: string;
  description: string;
}

const NAV_SECTIONS: readonly NavSection[] = [
  {
    id: "overview",
    label: "总览",
    plannedStage: "M1-06",
    description: "KPI、正在执行列表与需要我处理清单（只读骨架）。",
  },
  {
    id: "projects",
    label: "项目与流水线",
    plannedStage: "M1-06",
    description: "已登记项目与可复用流水线目录（只读）。",
  },
  {
    id: "sessions",
    label: "会话与运行",
    plannedStage: "M1-06",
    description: "6 阶段进度、虚拟化原始输出流与事件时间线。",
  },
  {
    id: "traces",
    label: "执行追踪",
    plannedStage: "M1-06",
    description: "Trace 历史回捞、断线续读与只读事件明细。",
  },
  {
    id: "bots",
    label: "多 Bot 编排",
    plannedStage: "M1-06 / M2",
    description: "角色、Provider、单轨模式与主备链只读目录。",
  },
  {
    id: "pa",
    label: "PA 委托对账",
    plannedStage: "M1-04 / M1-06",
    description: "PA CLI 只读 brief/history/projects 与租约脱敏展示。",
  },
  {
    id: "doctor",
    label: "环境体检",
    plannedStage: "M1-04 / M1-06",
    description: "SF doctor、AD Hub 只读探测与运行时版本检查。",
  },
];

export default function App() {
  const [selectedId, setSelectedId] = useState<string>("overview");
  const [status, setStatus] = useState<DesktopSkeletonStatus>(OFFLINE_SKELETON_STATUS);
  const [hostConnected, setHostConnected] = useState<boolean>(false);

  useEffect(() => {
    let active = true;
    void getDesktopStatus()
      .then((result) => {
        if (!active) return;
        setStatus(result.status);
        setHostConnected(result.hostConnected);
      })
      .catch(() => {
        if (!active) return;
        setStatus(OFFLINE_SKELETON_STATUS);
        setHostConnected(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const currentSection =
    NAV_SECTIONS.find((section) => section.id === selectedId) ?? NAV_SECTIONS[0];

  return (
    <div className="hq-shell" data-testid="hq-shell">
      <header className="hq-topbar">
        <div className="hq-brand">
          <span className="hq-brand-title">{status.appName}</span>
          <span className="hq-badge" data-testid="app-version">
            v{status.version}
          </span>
          <span className="hq-badge hq-badge-muted">{status.stage}</span>
        </div>
        <div className="hq-topbar-status">
          <span className="hq-pill" data-testid="host-status">
            宿主: {hostConnected ? "tauri-ipc" : "unavailable"}
          </span>
          <span className="hq-pill" data-testid="sf-status">
            SF: {status.sfStatus}
          </span>
          <span className="hq-pill" data-testid="pa-status">
            PA: {status.paStatus}
          </span>
          <span className="hq-pill" data-testid="transport-mode">
            单轨: {status.transportMode}
          </span>
          <button
            type="button"
            className="hq-btn"
            onClick={() => void hideToTray()}
            disabled={!status.trayConfigured}
          >
            隐藏到托盘
          </button>
          <button
            type="button"
            className="hq-btn hq-btn-danger"
            onClick={() => void quitDesktopApp()}
            disabled={!hostConnected}
          >
            退出
          </button>
        </div>
      </header>

      <div className="hq-banner" role="status" data-testid="offline-banner">
        只读离线骨架模式（M1-01）：尚未接入 SF 守护进程、PA CLI 与 AD Hub。所有外部状态如实标为
        unavailable / unknown，渲染层不持有任何凭据。
      </div>

      <main className="hq-columns">
        <nav className="hq-sidebar" aria-label="主导航">
          <div className="hq-panel-title">工作台导航</div>
          <ul className="hq-nav-list">
            {NAV_SECTIONS.map((section) => {
              const active = section.id === currentSection?.id;
              return (
                <li key={section.id}>
                  <button
                    type="button"
                    className={`hq-nav-item${active ? " is-active" : ""}`}
                    aria-current={active ? "page" : undefined}
                    onClick={() => setSelectedId(section.id)}
                  >
                    <span>{section.label}</span>
                    <span className="hq-nav-stage">{section.plannedStage}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>

        <section className="hq-content" aria-label="模块概览">
          <div className="hq-panel-title">{currentSection?.label}</div>
          <div className="hq-card">
            <h2>{currentSection?.label}（骨架占位）</h2>
            <p>{currentSection?.description}</p>
            <p className="hq-muted">
              当前里程碑：<code>M1-01</code> · 计划接入：<code>{currentSection?.plannedStage}</code>
            </p>
          </div>
          <div className="hq-card">
            <h3>安全与隔离边界</h3>
            <ul className="hq-checklist">
              <li data-testid="csp-status">
                CSP 策略：{status.cspConfigured ? "已配置（运行时未验证）" : "unknown"}
              </li>
              <li>渲染层凭据：无（零 token / 零 meta 注入）</li>
              <li>回环直连：已禁止（ESLint 阻断 fetch/WebSocket/EventSource）</li>
              <li data-testid="tray-status">
                托盘托管：{status.trayConfigured ? "已注册（运行时未验证）" : "unknown"}
              </li>
            </ul>
          </div>
        </section>

        <aside className="hq-inspector" aria-label="状态检查器">
          <div className="hq-panel-title">连接与状态检查器</div>
          <dl className="hq-kv">
            <div>
              <dt>SF Daemon</dt>
              <dd>{status.sfStatus}</dd>
            </div>
            <div>
              <dt>PA CLI</dt>
              <dd>{status.paStatus}</dd>
            </div>
            <div>
              <dt>AetherDesk Hub</dt>
              <dd>{status.adHubStatus}</dd>
            </div>
            <div>
              <dt>AsterGate / Orca</dt>
              <dd>{status.routingObserverStatus}</dd>
            </div>
            <div>
              <dt>传输轨道</dt>
              <dd>{status.transportMode}</dd>
            </div>
            <div>
              <dt>version/check 指纹</dt>
              <dd>unknown</dd>
            </div>
          </dl>
        </aside>
      </main>
    </div>
  );
}
