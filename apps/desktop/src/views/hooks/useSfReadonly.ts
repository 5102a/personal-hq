import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import {
  sfGetTraceTimeline,
  sfListCheckpoints,
  sfListFlowRuns,
  sfListFlows,
  sfListTraces,
  type CheckpointsResponseDto,
  type FlowRunsResponseDto,
  type FlowsResponseDto,
  type TraceReplayMode,
  type TraceTimelineDto,
  type TracesResponseDto,
} from "../../ipc";
import { globalQueryKey, scopedQueryKey, type ScopeSelector } from "../../store/queryKeys";
import { propagateHostState, viewStateFromQuery, type ViewState } from "../data/state";
import { useHostConnection } from "./useRegisteredSources";

export interface SfViewQueryResult<T> {
  readonly state: ViewState<T>;
  readonly retry?: () => void;
}

function projectKey(scope: ScopeSelector, resource: string, params: Readonly<Record<string, unknown>> = {}) {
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

function idleState<T>(reason: string): ViewState<T> {
  return { status: "idle", reason };
}

function emptyAware<T>(
  query: UseQueryResult<T>,
  isEmpty: (data: T) => boolean,
  emptyMessage: string,
): ViewState<T> {
  if (query.isSuccess) {
    return isEmpty(query.data)
      ? { status: "empty", message: emptyMessage }
      : { status: "ok", data: query.data };
  }
  return viewStateFromQuery(query);
}

function useScopedSfQuery<T>(
  scope: ScopeSelector | null,
  resource: string,
  queryFn: (scope: ScopeSelector) => Promise<T>,
  options: {
    readonly params?: Readonly<Record<string, unknown>>;
    readonly idleReason: string;
    readonly isEmpty?: (data: T) => boolean;
    readonly emptyMessage?: string;
  },
): SfViewQueryResult<T> {
  const host = useHostConnection();
  const enabled = host.connected && scope !== null;
  const query = useQuery({
    queryKey:
      scope === null
        ? globalQueryKey("sf-readonly-idle", { resource, ...options.params })
        : projectKey(scope, resource, options.params ?? {}),
    queryFn: () => {
      if (scope === null) {
        return Promise.reject(new Error("SF read-only scope missing"));
      }
      return queryFn(scope);
    },
    enabled,
  });

  let state: ViewState<T>;
  if (host.state.status !== "ok") {
    state = propagateHostState<T>(host.state);
  } else if (scope === null) {
    state = idleState<T>(options.idleReason);
  } else if (options.isEmpty !== undefined && options.emptyMessage !== undefined) {
    state = emptyAware(query, options.isEmpty, options.emptyMessage);
  } else {
    state = viewStateFromQuery(query);
  }
  return {
    state,
    retry: enabled ? () => void query.refetch() : undefined,
  };
}

export function useFlowsViewState(scope: ScopeSelector | null): SfViewQueryResult<FlowsResponseDto> {
  return useScopedSfQuery<FlowsResponseDto>(
    scope,
    "sf-flows",
    (selected) => sfListFlows(selected.factoryId, selected.projectId),
    {
      idleReason: "未选择项目（全局作用域）：请选择项目以查看 SF 组合流水线定义。",
      isEmpty: (data) => data.flows.length === 0,
      emptyMessage: "该项目暂无组合流水线定义。",
    },
  );
}

export function useFlowRunsViewState(
  scope: ScopeSelector | null,
): SfViewQueryResult<FlowRunsResponseDto> {
  return useScopedSfQuery<FlowRunsResponseDto>(
    scope,
    "sf-flow-runs",
    (selected) => sfListFlowRuns(selected.factoryId, selected.projectId),
    {
      idleReason: "未选择项目（全局作用域）：请选择项目以查看 SF 流水线运行摘要。",
      isEmpty: (data) => data.runs.length === 0,
      emptyMessage: "该项目暂无流水线运行记录。",
    },
  );
}

export function useCheckpointsViewState(
  scope: ScopeSelector | null,
): SfViewQueryResult<CheckpointsResponseDto> {
  return useScopedSfQuery<CheckpointsResponseDto>(
    scope,
    "sf-checkpoints",
    (selected) => sfListCheckpoints(selected.factoryId, selected.projectId),
    {
      idleReason: "未选择项目（全局作用域）：请选择项目以查看门禁检查点。",
      isEmpty: (data) => data.checkpoints.length === 0,
      emptyMessage: "该项目暂无门禁检查点记录。",
    },
  );
}

export function useTraceListQuery(scope: ScopeSelector | null): SfViewQueryResult<TracesResponseDto> {
  return useScopedSfQuery<TracesResponseDto>(
    scope,
    "sf-traces",
    (selected) => sfListTraces(selected.factoryId, selected.projectId),
    {
      idleReason: "未选择项目（全局作用域）：请选择项目以查看 Trace 运行。",
      isEmpty: (data) => data.traces.length === 0,
      emptyMessage: "该项目暂无 Trace 记录。",
    },
  );
}

export function useTraceTimelineQuery(
  scope: ScopeSelector | null,
  runId: string | null,
  mode: TraceReplayMode,
  afterSeq: number | null = null,
): SfViewQueryResult<TraceTimelineDto> {
  const host = useHostConnection();
  const enabled = host.connected && scope !== null && runId !== null;
  const query = useQuery({
    queryKey:
      scope === null || runId === null
        ? globalQueryKey("sf-trace-timeline-idle", { mode, afterSeq })
        : scopedQueryKey(
            {
              level: "run",
              factoryId: scope.factoryId,
              projectId: scope.projectId,
              runId,
              revision: 1,
            },
            "sf-trace-timeline",
            { mode, afterSeq },
          ),
    queryFn: () => {
      if (scope === null || runId === null) {
        return Promise.reject(new Error("trace timeline scope missing"));
      }
      return sfGetTraceTimeline(scope.factoryId, scope.projectId, runId, { mode, afterSeq });
    },
    enabled,
  });

  let state: ViewState<TraceTimelineDto>;
  if (host.state.status !== "ok") {
    state = propagateHostState<TraceTimelineDto>(host.state);
  } else if (scope === null) {
    state = idleState<TraceTimelineDto>(
      "未选择项目（全局作用域）：请选择项目后选择 Trace 运行以回放时间轴。",
    );
  } else if (runId === null) {
    state = idleState<TraceTimelineDto>("未选择 Trace 运行：请选择运行后查看时间轴回放。");
  } else {
    state = viewStateFromQuery(query);
  }
  return {
    state,
    retry: enabled ? () => void query.refetch() : undefined,
  };
}
