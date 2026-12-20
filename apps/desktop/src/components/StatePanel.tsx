import type { ViewState } from "../views/data/state";

export interface StatePanelProps<T> {
  readonly testId: string;
  readonly state: ViewState<T>;
  readonly onRetry?: () => void;
  readonly loadingLabel?: string;
}

/**
 * Renders every non-ok view state consistently. Error presentations come from
 * `errors.ts` (title/code/detail/kind); the panel never invents copy.
 */
export function StatePanel<T>({
  testId,
  state,
  onRetry,
  loadingLabel = "加载中…",
}: StatePanelProps<T>) {
  switch (state.status) {
    case "loading":
      return (
        <p className="hq-wb-muted" data-testid={`${testId}-loading`}>
          {loadingLabel}
        </p>
      );
    case "offline":
      return (
        <div className="hq-view-banner hq-view-banner-offline" role="status" data-testid={`${testId}-offline`}>
          <p className="hq-wb-card-title">
            {state.presentation.title}（<code>{state.presentation.code}</code>）
          </p>
          <p>{state.presentation.detail}</p>
          {state.presentation.allowsManualRetry && onRetry !== undefined && (
            <button type="button" className="hq-wb-btn" onClick={onRetry} data-testid={`${testId}-retry`}>
              重试连接
            </button>
          )}
        </div>
      );
    case "idle":
      return (
        <p className="hq-wb-muted" data-testid={`${testId}-idle`}>
          {state.reason}
        </p>
      );
    case "unavailable":
      return (
        <p className="hq-wb-muted" data-testid={`${testId}-unavailable`}>
          {state.reason}
        </p>
      );
    case "empty":
      return (
        <p className="hq-wb-muted" data-testid={`${testId}-empty`}>
          {state.message}
        </p>
      );
    case "error":
      return (
        <div className="hq-view-error" data-testid={`${testId}-error`}>
          <p className="hq-wb-error-title">{state.presentation.title}</p>
          <p className="hq-wb-error-code" data-testid={`${testId}-code`}>
            {state.presentation.code}
          </p>
          <p className="hq-wb-muted">{state.presentation.detail}</p>
          {state.presentation.allowsManualRetry && onRetry !== undefined && (
            <button type="button" className="hq-wb-btn" onClick={onRetry} data-testid={`${testId}-retry`}>
              重试
            </button>
          )}
        </div>
      );
    case "ok":
      return null;
  }
}
