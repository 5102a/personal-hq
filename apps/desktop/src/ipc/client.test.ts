import { invoke } from "@tauri-apps/api/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DesktopIpcError,
  adProbeHub,
  desktopAppQuit,
  desktopGetDbStatus,
  desktopGetStatus,
  desktopWindowHide,
  isDesktopIpcError,
  paGetBrief,
  paGetHistory,
  paGetProjects,
  sfGetTraceTimeline,
  sfListCheckpoints,
  sfListFlowRuns,
  sfListFlows,
  sfListTraces,
  sfResumeTraceStream,
} from "./client";
import { RENDERER_ERROR_CODES } from "./errors";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

const mockedInvoke = vi.mocked(invoke);

/** Command name paired with the wrapper that must invoke exactly that command. */
const COMMAND_WRAPPERS: readonly (readonly [string, () => Promise<unknown>])[] = [
  ["desktop_get_status", desktopGetStatus],
  ["desktop_window_hide", desktopWindowHide],
  ["desktop_app_quit", desktopAppQuit],
  ["pa_get_brief", paGetBrief],
  ["pa_get_history", async () => paGetHistory(0)],
  ["pa_get_projects", paGetProjects],
  ["ad_probe_hub", adProbeHub],
  ["desktop_get_db_status", desktopGetDbStatus],
  ["sf_list_flows", async () => sfListFlows("factory-a", "proj-a")],
  ["sf_list_flow_runs", async () => sfListFlowRuns("factory-a", "proj-a")],
  ["sf_list_checkpoints", async () => sfListCheckpoints("factory-a", "proj-a")],
  ["sf_list_traces", async () => sfListTraces("factory-a", "proj-a")],
  [
    "sf_get_trace_timeline",
    async () => sfGetTraceTimeline("factory-a", "proj-a", "run-1"),
  ],
  [
    "sf_resume_trace_stream",
    async () => sfResumeTraceStream("factory-a", "proj-a", "run-1", 7),
  ],
];

const COMMAND_ARGS: Readonly<Record<string, readonly unknown[] | undefined>> = {
  pa_get_history: [{ after: 0 }],
  sf_list_flows: [{ factoryId: "factory-a", projectId: "proj-a" }],
  sf_list_flow_runs: [{ factoryId: "factory-a", projectId: "proj-a" }],
  sf_list_checkpoints: [{ factoryId: "factory-a", projectId: "proj-a" }],
  sf_list_traces: [{ factoryId: "factory-a", projectId: "proj-a" }],
  sf_get_trace_timeline: [
    {
      factoryId: "factory-a",
      projectId: "proj-a",
      runId: "run-1",
      afterSeq: null,
      atSeq: null,
      mode: "first_anomaly",
    },
  ],
  sf_resume_trace_stream: [
    {
      factoryId: "factory-a",
      projectId: "proj-a",
      runId: "run-1",
      afterSeq: 7,
      maxEvents: null,
      idleMs: null,
    },
  ],
};

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ = {};
}

async function rejectionOf(promise: Promise<unknown>): Promise<DesktopIpcError> {
  try {
    await promise;
  } catch (error: unknown) {
    if (isDesktopIpcError(error)) {
      return error;
    }
    throw new Error("expected a DesktopIpcError rejection");
  }
  throw new Error("expected a rejection");
}

beforeEach(() => {
  mockedInvoke.mockReset();
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("typed IPC client without a Tauri runtime", () => {
  for (const [name, call] of COMMAND_WRAPPERS) {
    it(`fails closed for ${name} instead of returning offline data`, async () => {
      const error = await rejectionOf(call());
      expect(error.view.code).toBe(RENDERER_ERROR_CODES.hostUnavailable);
      expect(mockedInvoke).not.toHaveBeenCalled();
    });
  }
});

describe("typed IPC client with a Tauri runtime", () => {
  it("invokes each command by its registered host name", async () => {
    enableTauriRuntime();
    for (const [name, call] of COMMAND_WRAPPERS) {
      mockedInvoke.mockResolvedValueOnce(undefined);
      await call();
      expect(mockedInvoke).toHaveBeenLastCalledWith(name, ...(COMMAND_ARGS[name] ?? []));
    }
    expect(mockedInvoke).toHaveBeenCalledTimes(COMMAND_WRAPPERS.length);
  });

  it("sends no payload for argument-free commands", async () => {
    enableTauriRuntime();
    mockedInvoke.mockResolvedValueOnce({ appName: "Personal HQ" });
    await desktopGetStatus();
    expect(mockedInvoke.mock.calls[0]).toEqual(["desktop_get_status"]);
  });

  it("sends the history cursor as the host expects it", async () => {
    enableTauriRuntime();
    mockedInvoke.mockResolvedValueOnce({ entries: [], pageLimitReached: false, nextAfter: null });
    await paGetHistory(42);
    expect(mockedInvoke).toHaveBeenCalledWith("pa_get_history", { after: 42 });
  });

  it("normalizes a structured host rejection", async () => {
    enableTauriRuntime();
    mockedInvoke.mockRejectedValueOnce({ code: "PA_CLI_REJECTED", cliCode: "lease_expired" });
    const error = await rejectionOf(paGetBrief());
    expect(error.view.code).toBe("PA_CLI_REJECTED");
    expect(error.view.cliCode).toBe("lease_expired");
    expect(error.view.opaque).toBe(false);
  });

  it("normalizes a plain string rejection without inventing a host code", async () => {
    enableTauriRuntime();
    mockedInvoke.mockRejectedValueOnce("tray not registered");
    const error = await rejectionOf(desktopWindowHide());
    expect(error.view.code).toBe(RENDERER_ERROR_CODES.rejectedString);
    expect(error.view.rawMessage).toBe("tray not registered");
  });

  it("normalizes an unrecognized rejection payload", async () => {
    enableTauriRuntime();
    mockedInvoke.mockRejectedValueOnce({ unexpected: true });
    const error = await rejectionOf(adProbeHub());
    expect(error.view.code).toBe(RENDERER_ERROR_CODES.malformedRejection);
    expect(error.view.opaque).toBe(true);
  });

  it("returns the host payload unchanged on success", async () => {
    enableTauriRuntime();
    const status = {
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
    mockedInvoke.mockResolvedValueOnce(status);
    await expect(desktopGetStatus()).resolves.toEqual(status);
  });
});
