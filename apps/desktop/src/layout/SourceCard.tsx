import type { IpcErrorPresentation } from "../ipc/errors";

/**
 * A single fact rendered as plain text. Values are strings on purpose: the
 * renderer never interprets host data as markup.
 */
export interface Fact {
  readonly label: string;
  readonly value: string;
}

/** State of one read-only source card. */
export type SourceState<T> =
  | { readonly status: "loading" }
  | { readonly status: "idle"; readonly reason: string }
  | { readonly status: "ok"; readonly data: T }
  | { readonly status: "error"; readonly presentation: IpcErrorPresentation };

export interface SourceCardProps<T> {
  readonly label: string;
  readonly testId: string;
  readonly state: SourceState<T>;
  readonly renderFacts: (data: T) => readonly Fact[];
  readonly onRetry?: () => void;
}

export function SourceCard<T>({ label, testId, state, renderFacts, onRetry }: SourceCardProps<T>) {
  return (
    <section className="hq-wb-card" aria-label={label} data-testid={testId}>
      <h3 className="hq-wb-card-title">{label}</h3>
      {state.status === "loading" && <p className="hq-wb-muted">加载中…</p>}
      {state.status === "idle" && (
        <p className="hq-wb-muted" data-testid={`${testId}-idle`}>
          {state.reason}
        </p>
      )}
      {state.status === "ok" && (
        <dl className="hq-wb-kv" data-testid={`${testId}-facts`}>
          {renderFacts(state.data).map((fact) => (
            <div key={fact.label}>
              <dt>{fact.label}</dt>
              <dd>{fact.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {state.status === "error" && (
        <div className="hq-wb-error" data-testid={`${testId}-error`}>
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
      )}
    </section>
  );
}
