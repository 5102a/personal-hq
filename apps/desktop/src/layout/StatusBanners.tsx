import type { IpcErrorPresentation } from "../ipc/errors";

/** One degraded or blocked read-only source, as shown in the banner. */
export interface DegradedEntry {
  readonly source: string;
  readonly presentation: IpcErrorPresentation;
}

export interface OfflineBannerProps {
  readonly onRetry: () => void;
  readonly retrying: boolean;
}

/**
 * Persistent read-only offline banner (`ARCHITECTURE.md` §3.8). It states what
 * is unavailable; it never substitutes cached or fabricated values.
 */
export function OfflineBanner({ onRetry, retrying }: OfflineBannerProps) {
  return (
    <div className="hq-wb-banner hq-wb-banner-offline" role="status" data-testid="offline-banner">
      <span>
        只读离线模式：未连接 Tauri 宿主 IPC。所有外部状态如实标为 unavailable / unknown，渲染层不持有任何凭据，也不使用兜底数据。
      </span>
      <button type="button" className="hq-wb-btn" onClick={onRetry} disabled={retrying} data-testid="offline-retry">
        {retrying ? "重试中…" : "重试连接"}
      </button>
    </div>
  );
}

export interface DegradedBannerProps {
  readonly entries: readonly DegradedEntry[];
}

/** Lists every source that is degraded, blocked or otherwise unavailable. */
export function DegradedBanner({ entries }: DegradedBannerProps) {
  if (entries.length === 0) {
    return null;
  }
  return (
    <div className="hq-wb-banner hq-wb-banner-degraded" role="status" data-testid="degraded-banner">
      <p className="hq-wb-banner-title">部分只读来源不可用（{entries.length}）</p>
      <ul className="hq-wb-banner-list">
        {entries.map((entry) => (
          <li key={`${entry.source}:${entry.presentation.code}`}>
            <strong>{entry.source}</strong>：{entry.presentation.title}（
            <code>{entry.presentation.code}</code>）
          </li>
        ))}
      </ul>
    </div>
  );
}
