import { StatePanel } from "../components/StatePanel";
import type { ViewState } from "./data/state";
import type { BotSummary } from "./data/types";
import { formatUnknown } from "./format";
import { useBotsViewState } from "./hooks/useViewData";
import BotConfigPanel from "./BotConfigPanel";

export interface BotDirectoryViewProps {
  readonly state: ViewState<readonly BotSummary[]>;
  readonly onRetry?: () => void;
}

export function BotDirectoryView({ state, onRetry }: BotDirectoryViewProps) {
  return (
    <div className="hq-view" data-testid="bot-directory-view">
      <section className="hq-wb-card" data-testid="bot-directory-card">
        <h3 className="hq-wb-card-title">Bot 目录（来自 SF，只读）</h3>
        {state.status === "ok" ? (
          state.data.length === 0 ? (
            <p className="hq-wb-muted" data-testid="bot-directory-empty">
              SF Bot 目录为空。
            </p>
          ) : (
            <table className="hq-view-table" data-testid="bot-directory-table">
              <thead>
                <tr>
                  <th>id</th>
                  <th>role</th>
                  <th>provider</th>
                  <th>transportMode</th>
                  <th>status</th>
                  <th>model</th>
                </tr>
              </thead>
              <tbody>
                {state.data.map((bot) => (
                  <tr key={bot.id} data-testid={`bot-row-${bot.id}`}>
                    <td>{formatUnknown(bot.id)}</td>
                    <td>{formatUnknown(bot.role)}</td>
                    <td>{formatUnknown(bot.provider)}</td>
                    <td>{formatUnknown(bot.transportMode)}</td>
                    <td>{formatUnknown(bot.status)}</td>
                    <td>{formatUnknown(bot.model)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        ) : (
          <StatePanel testId="bot-directory-state" state={state} onRetry={onRetry} />
        )}
      </section>
    </div>
  );
}

export default function BotDirectorySection() {
  const bots = useBotsViewState();
  return (
    <>
      <BotDirectoryView state={bots.state} onRetry={bots.retry} />
      <BotConfigPanel />
    </>
  );
}
