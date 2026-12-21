import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import {
  adProbeHub,
  desktopGetDbStatus,
  desktopGetStatus,
  paGetAcceptanceRework,
  paGetAdjustmentExecution,
  paGetBrief,
  paGetChangeBriefing,
  paGetDecisionInbox,
  paGetDeliveryAcceptance,
  paGetGoalWorkspace,
  paGetOperatingView,
  paGetOutcomeProgress,
  paGetProjects,
  paGetSyncStatus,
  type AdHubSummaryDto,
  type DesktopDbStatus,
  type DesktopSkeletonStatus,
  type PaAcceptanceReworkDto,
  type PaAdjustmentExecutionDto,
  type PaBriefDto,
  type PaChangeBriefingDto,
  type PaDecisionInboxDto,
  type PaDeliveryAcceptanceDto,
  type PaGoalWorkspaceDto,
  type PaOperatingViewDto,
  type PaOutcomeProgressDto,
  type PaProjectsDto,
  type PaSyncStatusDto,
} from "../../ipc";
import { globalQueryKey } from "../../store/queryKeys";
import { viewStateFromQuery, type ViewState } from "../data/state";

export interface HostConnection {
  readonly query: UseQueryResult<DesktopSkeletonStatus>;
  readonly state: ViewState<DesktopSkeletonStatus>;
  readonly connected: boolean;
  readonly offline: boolean;
}

/**
 * Shared read-only queries over the registered IPC commands. Query keys match
 * `ShellWorkbench` so views reuse the same cache entries instead of issuing
 * duplicate IPC calls.
 */
export function useHostConnection(): HostConnection {
  const query = useQuery({
    queryKey: globalQueryKey("desktop-status"),
    queryFn: desktopGetStatus,
  });
  const state = viewStateFromQuery(query);
  return {
    query,
    state,
    connected: state.status === "ok",
    offline: state.status === "offline",
  };
}

export function usePaBriefQuery(enabled: boolean): UseQueryResult<PaBriefDto> {
  return useQuery({
    queryKey: globalQueryKey("pa-brief"),
    queryFn: paGetBrief,
    enabled,
  });
}

export function usePaProjectsQuery(enabled: boolean): UseQueryResult<PaProjectsDto> {
  return useQuery({
    queryKey: globalQueryKey("pa-projects"),
    queryFn: paGetProjects,
    enabled,
  });
}

export function usePaOperatingViewQuery(enabled: boolean): UseQueryResult<PaOperatingViewDto> {
  return useQuery({
    queryKey: globalQueryKey("pa-operating-view"),
    queryFn: paGetOperatingView,
    enabled,
  });
}

export function usePaAdjustmentExecutionQuery(
  enabled: boolean,
): UseQueryResult<PaAdjustmentExecutionDto> {
  return useQuery({
    queryKey: globalQueryKey("pa-adjustment-execution"),
    queryFn: paGetAdjustmentExecution,
    enabled,
  });
}

export function usePaDeliveryAcceptanceQuery(
  enabled: boolean,
): UseQueryResult<PaDeliveryAcceptanceDto> {
  return useQuery({
    queryKey: globalQueryKey("pa-delivery-acceptance"),
    queryFn: paGetDeliveryAcceptance,
    enabled,
  });
}

export function usePaOutcomeProgressQuery(
  enabled: boolean,
): UseQueryResult<PaOutcomeProgressDto> {
  return useQuery({
    queryKey: globalQueryKey("pa-outcome-progress"),
    queryFn: paGetOutcomeProgress,
    enabled,
  });
}

export function usePaAcceptanceReworkQuery(
  enabled: boolean,
): UseQueryResult<PaAcceptanceReworkDto> {
  return useQuery({
    queryKey: globalQueryKey("pa-acceptance-rework"),
    queryFn: paGetAcceptanceRework,
    enabled,
  });
}

export function usePaDecisionInboxQuery(
  enabled: boolean,
): UseQueryResult<PaDecisionInboxDto> {
  return useQuery({
    queryKey: globalQueryKey("pa-decision-inbox"),
    queryFn: paGetDecisionInbox,
    enabled,
  });
}

export function usePaChangeBriefingQuery(
  enabled: boolean,
): UseQueryResult<PaChangeBriefingDto> {
  return useQuery({
    queryKey: globalQueryKey("pa-change-briefing"),
    queryFn: paGetChangeBriefing,
    enabled,
  });
}

export function usePaSyncStatusQuery(enabled: boolean): UseQueryResult<PaSyncStatusDto> {
  return useQuery({
    queryKey: globalQueryKey("pa-sync-status"),
    queryFn: paGetSyncStatus,
    enabled,
  });
}

export function usePaGoalWorkspaceQuery(enabled: boolean): UseQueryResult<PaGoalWorkspaceDto> {
  return useQuery({
    queryKey: globalQueryKey("pa-goal-workspace"),
    queryFn: paGetGoalWorkspace,
    enabled,
  });
}

export function useAdHubQuery(enabled: boolean): UseQueryResult<AdHubSummaryDto> {
  return useQuery({
    queryKey: globalQueryKey("ad-hub"),
    queryFn: adProbeHub,
    enabled,
  });
}

export function useDbStatusQuery(enabled: boolean): UseQueryResult<DesktopDbStatus> {
  return useQuery({
    queryKey: globalQueryKey("desktop-db-status"),
    queryFn: desktopGetDbStatus,
    enabled,
  });
}
