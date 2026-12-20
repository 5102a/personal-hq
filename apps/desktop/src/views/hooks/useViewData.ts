import { useQuery } from "@tanstack/react-query";
import { describeIpcError } from "../../ipc";
import { globalQueryKey, scopedQueryKey, type ScopeSelector } from "../../store/queryKeys";
import { propagateHostState, type ViewState } from "../data/state";
import type {
  BotSummary,
  LogSnapshot,
  PipelineSummary,
  SessionDetail,
  SessionSummary,
  TraceSnapshot,
} from "../data/types";
import { useViewSources } from "../data/viewSourcesContext";
import { useHostConnection } from "./useRegisteredSources";

export interface ViewQueryResult<T> {
  readonly state: ViewState<T>;
  readonly retry: () => void;
}

function projectScopeKey(scope: ScopeSelector, resource: string, params: Readonly<Record<string, unknown>> = {}) {
  return scopedQueryKey(
    {
      level: "project",
      factoryId: scope.factoryId,
      projectId: scope.projectId,
      runId: null,
      revision: 1,
    },
    resource,
    params,
  );
}

function errorOrLoading<T>(query: {
  readonly isError: boolean;
  readonly error: unknown;
}): ViewState<T> {
  if (query.isError) {
    return { status: "error", presentation: describeIpcError(query.error) };
  }
  return { status: "loading" };
}

export function usePipelinesViewState(scope: ScopeSelector | null): ViewQueryResult<readonly PipelineSummary[]> {
  const host = useHostConnection();
  const source = useViewSources().pipelines;
  const query = useQuery({
    queryKey:
      scope === null
        ? globalQueryKey("pipelines", { scope: null })
        : projectScopeKey(scope, "pipelines"),
    queryFn: () => {
      if (scope === null) {
        return Promise.reject(new Error("pipelines scope missing"));
      }
      return source.list({ scope });
    },
    enabled: host.connected && scope !== null && source.available,
  });

  let state: ViewState<readonly PipelineSummary[]>;
  if (host.state.status !== "ok") {
    state = propagateHostState(host.state);
  } else if (scope === null) {
    state = { status: "idle", reason: "未选择项目（全局作用域）：请选择项目以查看流水线。" };
  } else if (!source.available) {
    state = { status: "unavailable", reason: source.unavailableReason };
  } else if (query.isSuccess) {
    state =
      query.data.length === 0
        ? { status: "empty", message: "该项目暂无流水线记录。" }
        : { status: "ok", data: query.data };
  } else {
    state = errorOrLoading(query);
  }
  return { state, retry: () => void query.refetch() };
}

export function useSessionsViewState(scope: ScopeSelector | null): ViewQueryResult<readonly SessionSummary[]> {
  const host = useHostConnection();
  const source = useViewSources().sessions;
  const query = useQuery({
    queryKey: scope === null ? globalQueryKey("sessions") : projectScopeKey(scope, "sessions"),
    queryFn: () => source.list(scope),
    enabled: host.connected && source.available,
  });

  let state: ViewState<readonly SessionSummary[]>;
  if (host.state.status !== "ok") {
    state = propagateHostState(host.state);
  } else if (!source.available) {
    state = { status: "unavailable", reason: source.unavailableReason };
  } else if (query.isSuccess) {
    state =
      query.data.length === 0
        ? { status: "empty", message: "暂无会话记录。" }
        : { status: "ok", data: query.data };
  } else {
    state = errorOrLoading(query);
  }
  return { state, retry: () => void query.refetch() };
}

export function useSessionDetailViewState(sessionId: string | null): ViewQueryResult<SessionDetail> {
  const host = useHostConnection();
  const source = useViewSources().sessions;
  const query = useQuery({
    queryKey: globalQueryKey("session-detail", { sessionId }),
    queryFn: () => {
      if (sessionId === null) {
        return Promise.reject(new Error("session id missing"));
      }
      return source.detail(sessionId);
    },
    enabled: host.connected && source.available && sessionId !== null && sessionId.trim().length > 0,
  });

  let state: ViewState<SessionDetail>;
  if (host.state.status !== "ok") {
    state = propagateHostState(host.state);
  } else if (!source.available) {
    state = { status: "unavailable", reason: source.unavailableReason };
  } else if (sessionId === null || sessionId.trim().length === 0) {
    state = { status: "empty", message: "未选择会话。" };
  } else if (query.isSuccess) {
    state = { status: "ok", data: query.data };
  } else {
    state = errorOrLoading(query);
  }
  return { state, retry: () => void query.refetch() };
}

export function useLogsViewState(
  sessionId: string | null,
  afterSeq: number | null,
): ViewQueryResult<LogSnapshot> {
  const host = useHostConnection();
  const source = useViewSources().logs;
  const query = useQuery({
    queryKey: globalQueryKey("logs", { sessionId, afterSeq }),
    queryFn: () => {
      if (sessionId === null) {
        return Promise.reject(new Error("session id missing"));
      }
      return source.load({ sessionId, afterSeq });
    },
    enabled: host.connected && source.available && sessionId !== null && sessionId.trim().length > 0,
  });

  let state: ViewState<LogSnapshot>;
  if (host.state.status !== "ok") {
    state = propagateHostState(host.state);
  } else if (sessionId === null || sessionId.trim().length === 0) {
    state = { status: "empty", message: "未选择会话：请选择会话后查看日志。" };
  } else if (!source.available) {
    state = { status: "unavailable", reason: source.unavailableReason };
  } else if (query.isSuccess) {
    state =
      query.data.lines.length === 0 && query.data.gap === null
        ? { status: "empty", message: "该会话暂无日志输出。" }
        : { status: "ok", data: query.data };
  } else {
    state = errorOrLoading(query);
  }
  return { state, retry: () => void query.refetch() };
}

export function useTracesViewState(
  scope: ScopeSelector | null,
  afterSeq: number | null,
): ViewQueryResult<TraceSnapshot> {
  const host = useHostConnection();
  const source = useViewSources().traces;
  const query = useQuery({
    queryKey:
      scope === null
        ? globalQueryKey("traces", { afterSeq })
        : projectScopeKey(scope, "traces", { afterSeq }),
    queryFn: () => source.load({ scope, afterSeq }),
    enabled: host.connected && source.available,
  });

  let state: ViewState<TraceSnapshot>;
  if (host.state.status !== "ok") {
    state = propagateHostState(host.state);
  } else if (!source.available) {
    state = { status: "unavailable", reason: source.unavailableReason };
  } else if (query.isSuccess) {
    state =
      query.data.events.length === 0 && query.data.gap === null
        ? { status: "empty", message: "暂无 Trace 事件。" }
        : { status: "ok", data: query.data };
  } else {
    state = errorOrLoading(query);
  }
  return { state, retry: () => void query.refetch() };
}

export function useBotsViewState(): ViewQueryResult<readonly BotSummary[]> {
  const host = useHostConnection();
  const source = useViewSources().bots;
  const query = useQuery({
    queryKey: globalQueryKey("bots"),
    queryFn: () => source.list(),
    enabled: host.connected && source.available,
  });

  let state: ViewState<readonly BotSummary[]>;
  if (host.state.status !== "ok") {
    state = propagateHostState(host.state);
  } else if (!source.available) {
    state = { status: "unavailable", reason: source.unavailableReason };
  } else if (query.isSuccess) {
    state =
      query.data.length === 0
        ? { status: "empty", message: "SF Bot 目录为空。" }
        : { status: "ok", data: query.data };
  } else {
    state = errorOrLoading(query);
  }
  return { state, retry: () => void query.refetch() };
}
