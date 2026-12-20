import type { UseQueryResult } from "@tanstack/react-query";
import { describeIpcError, RENDERER_ERROR_CODES, type IpcErrorPresentation } from "../../ipc";

/**
 * Renderer-only view state. Every view renders one of these honestly:
 * loading, offline (no Tauri runtime), idle (needs a selection), unavailable
 * (source not wired to a registered IPC command), empty, error or ok.
 */
export type ViewState<T> =
  | { readonly status: "loading" }
  | { readonly status: "offline"; readonly presentation: IpcErrorPresentation }
  | { readonly status: "idle"; readonly reason: string }
  | { readonly status: "unavailable"; readonly reason: string }
  | { readonly status: "empty"; readonly message: string }
  | { readonly status: "error"; readonly presentation: IpcErrorPresentation }
  | { readonly status: "ok"; readonly data: T };

/** Normalizes a thrown rejection into offline or error presentation. */
export function errorStateOf(
  error: unknown,
): { readonly status: "offline" | "error"; readonly presentation: IpcErrorPresentation } {
  const presentation = describeIpcError(error);
  return presentation.code === RENDERER_ERROR_CODES.hostUnavailable
    ? { status: "offline", presentation }
    : { status: "error", presentation };
}

/** Maps a react-query result into a view state. */
export function viewStateFromQuery<T>(query: UseQueryResult<T>): ViewState<T> {
  if (query.isSuccess) {
    return { status: "ok", data: query.data };
  }
  if (query.isError) {
    return errorStateOf(query.error);
  }
  return { status: "loading" };
}

/**
 * Propagates the host-level state while the host is not connected, so every
 * view reports the same honest offline/error/loading condition.
 */
export function propagateHostState<T>(hostState: ViewState<unknown>): ViewState<T> {
  switch (hostState.status) {
    case "loading":
      return { status: "loading" };
    case "offline":
      return { status: "offline", presentation: hostState.presentation };
    case "idle":
      return { status: "idle", reason: hostState.reason };
    case "unavailable":
      return { status: "unavailable", reason: hostState.reason };
    case "empty":
      return { status: "empty", message: hostState.message };
    case "error":
      return { status: "error", presentation: hostState.presentation };
    case "ok":
      return { status: "loading" };
  }
}

/** View state for a registered IPC query gated on host connectivity. */
export function gateOnHost<T>(hostState: ViewState<unknown>, query: UseQueryResult<T>): ViewState<T> {
  if (hostState.status === "ok") {
    return viewStateFromQuery(query);
  }
  return propagateHostState<T>(hostState);
}
