import { invoke } from "@tauri-apps/api/core";

export interface DesktopSkeletonStatus {
  appName: string;
  version: string;
  stage: string;
  transportMode: string;
  sfStatus: string;
  paStatus: string;
  adHubStatus: string;
  routingObserverStatus: string;
  trayConfigured: boolean;
  cspConfigured: boolean;
}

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

function hasTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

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
