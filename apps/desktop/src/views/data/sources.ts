import type { ScopeSelector } from "../../store/queryKeys";
import type {
  BotSummary,
  LogSnapshot,
  LogsRequest,
  PipelineSummary,
  PipelinesRequest,
  SessionDetail,
  SessionSummary,
  TraceSnapshot,
  TracesRequest,
} from "./types";

/**
 * Data-source interfaces for the M1-06 views whose SF read-only proxies are not
 * registered in the Rust host yet. The production defaults report
 * `available: false` so the UI shows an honest unavailable state; tests inject
 * fixture implementations through `ViewSourcesProvider`.
 */
export interface PipelinesSource {
  readonly available: boolean;
  readonly unavailableReason: string;
  list(request: PipelinesRequest): Promise<readonly PipelineSummary[]>;
}

export interface SessionsSource {
  readonly available: boolean;
  readonly unavailableReason: string;
  list(scope: ScopeSelector | null): Promise<readonly SessionSummary[]>;
  detail(sessionId: string): Promise<SessionDetail>;
}

export interface LogsSource {
  readonly available: boolean;
  readonly unavailableReason: string;
  load(request: LogsRequest): Promise<LogSnapshot>;
}

export interface TracesSource {
  readonly available: boolean;
  readonly unavailableReason: string;
  load(request: TracesRequest): Promise<TraceSnapshot>;
}

export interface BotsSource {
  readonly available: boolean;
  readonly unavailableReason: string;
  list(): Promise<readonly BotSummary[]>;
}

export interface ViewSources {
  readonly pipelines: PipelinesSource;
  readonly sessions: SessionsSource;
  readonly logs: LogsSource;
  readonly traces: TracesSource;
  readonly bots: BotsSource;
}

const REGISTERED_COMMANDS_NOTE =
  "当前 Tauri 宿主仅注册只读命令 desktop_get_status / pa_get_brief / pa_get_history / pa_get_operating_view / pa_adjustment_execution / pa_delivery_acceptance / pa_outcome_progress / pa_decision_inbox / pa_get_projects / pa_get_sync_status / pa_goal_workspace / pa_goal_draft / pa_goal_proposal_preview / ad_probe_hub / desktop_get_db_status，以及 M2-01 受控写命令 sf_write_preflight / sf_write_confirm 与 PA 显式确认命令 pa_goal_revise_confirm / pa_goal_proposal_confirm；";

export const UNAVAILABLE_REASONS = {
  pipelines: `${REGISTERED_COMMANDS_NOTE}SF 流水线只读代理尚未注册，流水线数据源 unavailable，不展示假数据。`,
  sessions: `${REGISTERED_COMMANDS_NOTE}SF 会话只读代理尚未注册，会话详情数据源 unavailable，不展示假数据。`,
  logs: `${REGISTERED_COMMANDS_NOTE}会话日志流只读代理尚未注册，日志数据源 unavailable，不展示假数据。`,
  traces: `${REGISTERED_COMMANDS_NOTE}Trace 流只读代理尚未注册，Trace 数据源 unavailable，不展示假数据。`,
  bots: `${REGISTERED_COMMANDS_NOTE}SF Bot 目录只读代理尚未注册，Bot 目录数据源 unavailable，不展示假数据。`,
} as const;

function rejected<T>(reason: string): Promise<T> {
  return Promise.reject(new Error(reason));
}

/** Production defaults: every unimplemented source is explicitly unavailable. */
export const DEFAULT_VIEW_SOURCES: ViewSources = {
  pipelines: {
    available: false,
    unavailableReason: UNAVAILABLE_REASONS.pipelines,
    list: () => rejected(UNAVAILABLE_REASONS.pipelines),
  },
  sessions: {
    available: false,
    unavailableReason: UNAVAILABLE_REASONS.sessions,
    list: () => rejected(UNAVAILABLE_REASONS.sessions),
    detail: () => rejected(UNAVAILABLE_REASONS.sessions),
  },
  logs: {
    available: false,
    unavailableReason: UNAVAILABLE_REASONS.logs,
    load: () => rejected(UNAVAILABLE_REASONS.logs),
  },
  traces: {
    available: false,
    unavailableReason: UNAVAILABLE_REASONS.traces,
    load: () => rejected(UNAVAILABLE_REASONS.traces),
  },
  bots: {
    available: false,
    unavailableReason: UNAVAILABLE_REASONS.bots,
    list: () => rejected(UNAVAILABLE_REASONS.bots),
  },
};
