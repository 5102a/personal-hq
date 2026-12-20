import { invoke } from "@tauri-apps/api/core";
import { hasTauriRuntime } from "./client";
import type { DesktopSkeletonStatus } from "./dto";

// M1-01 surface still consumed by `src/App.tsx`; it keeps its "return the
// offline DTO" semantics, while the DTO type and runtime probe are shared with
// the M1-05 contract layer instead of being declared twice.
export type { DesktopSkeletonStatus };

export const OFFLINE_SKELETON_STATUS: DesktopSkeletonStatus = {
  appName: "Personal HQ",
  version: "0.1.0",
  stage: "m1-01-skeleton",
  transportMode: "unknown",
  sfStatus: "unavailable",
  paStatus: "unavailable",
  adHubStatus: "unavailable",
  routingObserverStatus: "unavailable",
  trayConfigured: false,
  cspConfigured: false,
};

export async function getDesktopStatus(): Promise<{
  status: DesktopSkeletonStatus;
  hostConnected: boolean;
}> {
  if (!hasTauriRuntime()) {
    return { status: OFFLINE_SKELETON_STATUS, hostConnected: false };
  }
  const status = await invoke<DesktopSkeletonStatus>("desktop_get_status");
  return { status, hostConnected: true };
}

export async function hideToTray(): Promise<boolean> {
  if (!hasTauriRuntime()) {
    return false;
  }
  await invoke("desktop_window_hide");
  return true;
}

export async function quitDesktopApp(): Promise<boolean> {
  if (!hasTauriRuntime()) {
    return false;
  }
  await invoke("desktop_app_quit");
  return true;
}
