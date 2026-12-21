import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  IPC_COMMAND_NAMES,
  MUTATION_IPC_COMMANDS,
  describeIpcError,
  type PaAcceptanceReworkDto,
} from "../src/ipc";
import { createDesktopQueryClient } from "../src/store/queryClient";
import { INITIAL_WORKBENCH_STATE, useWorkbenchStore } from "../src/store/workbenchStore";
import { AcceptanceReworkView } from "../src/views/AcceptanceReworkView";
import { readAcceptanceRework } from "../src/views/acceptanceReworkModel";
import DeliveryAcceptanceSection, {
  DeliveryAcceptanceView,
} from "../src/views/DeliveryAcceptanceView";
import {
  HOST_STATUS,
  PA_ACCEPTANCE_REWORK,
  PA_DELIVERY_ACCEPTANCE,
} from "./fixtures/viewFixtures";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const DESKTOP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(DESKTOP_ROOT, "..", "..");

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ = {};
}

function cloneFixture(): PaAcceptanceReworkDto {
  return JSON.parse(JSON.stringify(PA_ACCEPTANCE_REWORK)) as PaAcceptanceReworkDto;
}

function mutate(change: (draft: PaAcceptanceReworkDto) => void): PaAcceptanceReworkDto {
  const draft = cloneFixture();
  change(draft);
  return draft;
}

beforeEach(() => {
  invokeMock.mockReset();
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("readAcceptanceRework", () => {
  it("accepts the synthetic valid fixture and keeps all derived fields", () => {
    const view = readAcceptanceRework(cloneFixture());
    expect(view).not.toBeNull();
    expect(view?.schema).toBe("pa-rework-tracking/v1");
    expect(view?.origin).toBe("synthetic");
    expect(view?.counts).toEqual({
      items: 2,
      passed: 2,
      returned: 0,
      recurred: 0,
      unknown: 0,
      standards: 1,
      returns: 2,
      versions: 3,
      retests: 3,
      failedRetests: 0,
      recurrences: 1,
      reopened: 1,
    });
    expect(view?.finalResult).toMatchObject({
      verdict: "passed",
      verdictLabel: "通过（返工后全部达标）",
      numerator: 2,
      denominator: 2,
      blocked: false,
      reopenedCount: 1,
    });
    const recovered = view?.items.find((item) => item.id === "rework-stream-reconnect");
    expect(recovered?.status).toBe("passed");
    expect(recovered?.recoveryStatus).toBe("recovered");
    expect(recovered?.reopenCount).toBe(1);
  });

  it("rejects non-object, legacy schema, extra keys, and missing sections", () => {
    expect(readAcceptanceRework(null)).toBeNull();
    expect(readAcceptanceRework([])).toBeNull();
    expect(readAcceptanceRework({ ...cloneFixture(), schema: "pa-rework-tracking/v0" })).toBeNull();
    expect(readAcceptanceRework({ ...cloneFixture(), extra: true })).toBeNull();
    const withoutStandards = cloneFixture();
    delete (withoutStandards as Partial<PaAcceptanceReworkDto>).standards;
    expect(readAcceptanceRework(withoutStandards)).toBeNull();
  });

  it("fails closed when derived counts, final verdict, or labels are tampered", () => {
    expect(
      readAcceptanceRework(
        mutate((draft) => {
          draft.counts.items = 3;
        }),
      ),
    ).toBeNull();
    expect(
      readAcceptanceRework(
        mutate((draft) => {
          draft.finalResult.blocked = true;
        }),
      ),
    ).toBeNull();
    expect(
      readAcceptanceRework(
        mutate((draft) => {
          draft.items[0]!.statusLabel = "任意改写标签";
        }),
      ),
    ).toBeNull();
    expect(
      readAcceptanceRework(
        mutate((draft) => {
          draft.finalResult.verdict = "returned";
        }),
      ),
    ).toBeNull();
    expect(
      readAcceptanceRework(
        mutate((draft) => {
          draft.counts.standards = 0;
        }),
      ),
    ).toBeNull();
  });

  it("fails closed when the original standard is rewritten or its hash tampered", () => {
    // Rewrite the standard AND its bound copy while keeping the old hash:
    // the canonical SHA-256 recomputation must reject the snapshot.
    expect(
      readAcceptanceRework(
        mutate((draft) => {
          draft.standards[0]!.acceptance = "被改写后的新验收要求";
          draft.items[0]!.boundStandard!.acceptance = "被改写后的新验收要求";
        }),
      ),
    ).toBeNull();
    expect(
      readAcceptanceRework(
        mutate((draft) => {
          draft.standards[0]!.criteria = ["只有一条要求"];
          draft.items[0]!.boundStandard!.criteria = ["只有一条要求"];
        }),
      ),
    ).toBeNull();
    expect(
      readAcceptanceRework(
        mutate((draft) => {
          const changed = "f".repeat(64);
          draft.standards[0]!.contentSha256 = changed;
          draft.items[0]!.boundStandard!.contentSha256 = changed;
          draft.items[0]!.returns[0]!.standardSha256 = changed;
          draft.items[1]!.boundStandard!.contentSha256 = changed;
          draft.items[1]!.returns[0]!.standardSha256 = changed;
        }),
      ),
    ).toBeNull();
    expect(
      readAcceptanceRework(
        mutate((draft) => {
          draft.items[0]!.boundStandard!.revision = 2;
        }),
      ),
    ).toBeNull();
    expect(
      readAcceptanceRework(
        mutate((draft) => {
          draft.items[0]!.boundStandard!.contentSha256 = "a".repeat(64);
        }),
      ),
    ).toBeNull();
  });

  it("fails closed when the counterexample, related regressions, or machine evidence is skipped", () => {
    expect(
      readAcceptanceRework(
        mutate((draft) => {
          draft.items[0]!.retests[0]!.counterexampleResult = "failed";
        }),
      ),
    ).toBeNull();
    expect(
      readAcceptanceRework(
        mutate((draft) => {
          draft.items[0]!.retests[0]!.regressionRuns =
            draft.items[0]!.retests[0]!.regressionRuns.slice(0, 1);
        }),
      ),
    ).toBeNull();
    expect(
      readAcceptanceRework(
        mutate((draft) => {
          draft.items[0]!.retests[0]!.evidenceKind = "screenshot";
        }),
      ),
    ).toBeNull();
    expect(
      readAcceptanceRework(
        mutate((draft) => {
          draft.items[0]!.retests[0]!.evidenceStatus = "pending";
        }),
      ),
    ).toBeNull();
    expect(
      readAcceptanceRework(
        mutate((draft) => {
          draft.items[0]!.retests[0]!.qualified = false;
        }),
      ),
    ).toBeNull();
  });

  it("fails closed when a new version has stale evidence or the version chain breaks", () => {
    expect(
      readAcceptanceRework(
        mutate((draft) => {
          const item = draft.items[0]!;
          item.versions.push({
            id: "version-audio-2",
            versionNumber: 2,
            previousVersionId: "version-audio-1",
            owner: "owner-synthetic",
            artifactRef: "synthetic://artifacts/audio-v2.zip",
            evidenceRefs: ["synthetic://evidence/audio-v2.log"],
            submittedAt: "2026-12-21T04:00:00Z",
          });
          item.latestVersionId = "version-audio-2";
          item.latestVersionNumber = 2;
          item.versionCount = 2;
          draft.counts.versions = 4;
        }),
      ),
    ).toBeNull();
    expect(
      readAcceptanceRework(
        mutate((draft) => {
          draft.items[1]!.versions[1]!.previousVersionId = null;
        }),
      ),
    ).toBeNull();
    expect(
      readAcceptanceRework(
        mutate((draft) => {
          draft.items[0]!.versions[0]!.versionNumber = 2;
        }),
      ),
    ).toBeNull();
    expect(
      readAcceptanceRework(
        mutate((draft) => {
          draft.items[0]!.versions[0]!.owner = "another-owner";
        }),
      ),
    ).toBeNull();
  });

  it("fails closed when recurrence recovery is misreported or a recurrence is not reopened", () => {
    expect(
      readAcceptanceRework(
        mutate((draft) => {
          draft.items[1]!.recoveryStatus = "not_needed";
          draft.items[1]!.recoveryLabel = "未发生复发";
        }),
      ),
    ).toBeNull();
    expect(
      readAcceptanceRework(
        mutate((draft) => {
          draft.items[1]!.recurrences = [];
          draft.items[1]!.reopenCount = 0;
          draft.items[1]!.recurrenceCount = 0;
          draft.counts.recurrences = 0;
          draft.counts.reopened = 0;
          draft.finalResult.reopenedCount = 0;
        }),
      ),
    ).toBeNull();
    expect(
      readAcceptanceRework(
        mutate((draft) => {
          const item = draft.items[1]!;
          item.versions = item.versions.slice(0, 1);
          item.retests = item.retests.slice(0, 1);
          item.latestVersionId = "version-stream-1";
          item.latestVersionNumber = 1;
          item.latestRetestAttempt = 1;
          item.latestRetestQualified = true;
          item.versionCount = 1;
          item.retestCount = 1;
          // Still claims passed after recurrence without any post-recurrence fix.
        }),
      ),
    ).toBeNull();
  });
});

describe("AcceptanceReworkView", () => {
  it("renders immutable standards, statuses, recovery, machine evidence, and final verdict", () => {
    render(
      <AcceptanceReworkView state={{ status: "ok", data: cloneFixture() }} />,
    );

    expect(screen.getByTestId("pa-acceptance-rework-origin")).toHaveTextContent("合成数据");
    expect(screen.getByTestId("pa-acceptance-rework-count-items")).toHaveTextContent("2");
    expect(screen.getByTestId("pa-acceptance-rework-count-statuses")).toHaveTextContent(
      "2 / 0 / 0 / 0",
    );
    expect(screen.getByTestId("pa-acceptance-rework-final-verdict")).toHaveTextContent(
      "通过（返工后全部达标）",
    );
    expect(screen.getByTestId("pa-acceptance-rework-final-verdict")).toHaveTextContent("2/2");
    expect(screen.getByTestId("pa-acceptance-rework-standard-std-rework-1-1")).toHaveTextContent(
      "原始标准",
    );
    expect(screen.getByTestId("pa-acceptance-rework-item-rework-audio-sync")).toHaveTextContent(
      "音频同步失败项",
    );
    expect(screen.getByTestId("pa-acceptance-rework-status-rework-audio-sync")).toHaveTextContent(
      "返工后通过",
    );
    expect(
      screen.getByTestId("pa-acceptance-rework-recovery-rework-audio-sync"),
    ).toHaveTextContent("未发生复发");
    expect(
      screen.getByTestId("pa-acceptance-rework-sample-rework-audio-sync"),
    ).toHaveTextContent("counterexample://audio-sync-offset");
    expect(
      screen.getByTestId("pa-acceptance-rework-sample-rework-audio-sync"),
    ).toHaveTextContent("regression://player-sync");
    expect(
      screen.getByTestId("pa-acceptance-rework-retest-rework-stream-reconnect-2"),
    ).toHaveTextContent("真机验证（机器证据）");
    expect(
      screen.getByTestId("pa-acceptance-rework-recurrence-rework-stream-reconnect-1"),
    ).toHaveTextContent("断网重连再次超时");
    expect(
      screen.getByTestId("pa-acceptance-rework-recovery-rework-stream-reconnect"),
    ).toHaveTextContent("复发后已修复通过");
    expect(screen.queryByTestId("pa-acceptance-rework-invalid")).not.toBeInTheDocument();
    expect(screen.queryByTestId("pa-acceptance-rework-blocked-rework-audio-sync")).toBeNull();
  });

  it("renders blocked items as unknown/blocked and never as passed", () => {
    const blocked = mutate((draft) => {
      draft.items[0]!.blocked = true;
      draft.items[0]!.status = "unknown";
      draft.items[0]!.statusLabel = "未知（数据不可信，不判通过）";
      draft.items[0]!.recoveryStatus = "unknown";
      draft.items[0]!.recoveryLabel = "未知（数据不可信）";
      draft.items[0]!.passed = false;
      draft.items[0]!.boundStandard = null;
      draft.items[0]!.failedSample = null;
      draft.counts.passed = 1;
      draft.counts.unknown = 1;
      draft.finalResult.verdict = "unknown";
      draft.finalResult.verdictLabel = "未知（数据不可信，不判通过）";
      draft.finalResult.numerator = 1;
      draft.finalResult.blocked = true;
    });
    render(<AcceptanceReworkView state={{ status: "ok", data: blocked }} />);
    expect(
      screen.getByTestId("pa-acceptance-rework-blocked-rework-audio-sync"),
    ).toHaveTextContent("fail-closed");
    expect(screen.getByTestId("pa-acceptance-rework-final-verdict")).toHaveTextContent(
      "未知（数据不可信，不判通过）",
    );
    expect(screen.getByTestId("pa-acceptance-rework-final-verdict")).toHaveTextContent(
      "已阻断：是",
    );
  });

  it("fails closed on invalid payloads and does not render partial data", () => {
    const onRetry = vi.fn();
    const invalid = mutate((draft) => {
      draft.items[0]!.retests[0]!.evidenceKind = "screenshot";
    });
    render(
      <AcceptanceReworkView
        state={{ status: "ok", data: invalid }}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByTestId("pa-acceptance-rework-invalid")).toBeInTheDocument();
    expect(screen.queryByTestId("pa-acceptance-rework-item-rework-audio-sync")).toBeNull();
    expect(screen.queryByTestId("pa-acceptance-rework-final-verdict")).toBeNull();
    expect(screen.queryByText("返工后通过")).toBeNull();
    expect(screen.queryByText("通过（返工后全部达标）")).toBeNull();
    fireEvent.click(screen.getByTestId("pa-acceptance-rework-invalid-retry"));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("surfaces a rework query error with retry and keeps the delivery view available", () => {
    const onReworkRetry = vi.fn();
    render(
      <DeliveryAcceptanceView
        state={{ status: "ok", data: PA_DELIVERY_ACCEPTANCE }}
        reworkState={{
          status: "error",
          presentation: describeIpcError({ code: "PA_CLI_TIMEOUT" }),
        }}
        onReworkRetry={onReworkRetry}
      />,
    );
    expect(screen.getByTestId("pa-delivery-acceptance-deliverables")).toBeInTheDocument();
    expect(screen.getByTestId("pa-acceptance-rework-state-error")).toHaveTextContent(
      "PA_CLI_TIMEOUT",
    );
    expect(screen.queryByTestId("pa-acceptance-rework-final-verdict")).toBeNull();
    fireEvent.click(screen.getByTestId("pa-acceptance-rework-state-retry"));
    expect(onReworkRetry).toHaveBeenCalledTimes(1);
  });

  it("renders the rework section inside a delivered acceptance page while loading", () => {
    render(
      <DeliveryAcceptanceView state={{ status: "ok", data: PA_DELIVERY_ACCEPTANCE }} />,
    );
    expect(screen.getByTestId("pa-acceptance-rework-view")).toBeInTheDocument();
    expect(screen.getByTestId("pa-acceptance-rework-state-loading")).toBeInTheDocument();
  });
});

describe("DeliveryAcceptanceSection rework wiring", () => {
  function installHost(rework: unknown | (() => unknown) = PA_ACCEPTANCE_REWORK): void {
    invokeMock.mockImplementation((command: string) => {
      switch (command) {
        case "desktop_get_status":
          return Promise.resolve(HOST_STATUS);
        case "pa_delivery_acceptance":
          return Promise.resolve(PA_DELIVERY_ACCEPTANCE);
        case "pa_acceptance_rework":
          return Promise.resolve(typeof rework === "function" ? rework() : rework);
        default:
          return Promise.reject(new Error(`unexpected command: ${command}`));
      }
    });
  }

  it("loads the read-only rework view via pa_acceptance_rework", async () => {
    enableTauriRuntime();
    installHost();
    render(
      <QueryClientProvider client={createDesktopQueryClient()}>
        <DeliveryAcceptanceSection />
      </QueryClientProvider>,
    );

    expect(
      await screen.findByTestId("pa-acceptance-rework-item-rework-audio-sync"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("pa-acceptance-rework-final-verdict")).toHaveTextContent(
      "通过（返工后全部达标）",
    );
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("pa_acceptance_rework"));
    expect(invokeMock).toHaveBeenCalledWith("pa_delivery_acceptance");
    const commands = invokeMock.mock.calls.map(([command]) => command);
    expect(
      commands.every(
        (command) => !(MUTATION_IPC_COMMANDS as readonly string[]).includes(command as string),
      ),
    ).toBe(true);
  });

  it("shows a rework error without fabricating a passed verdict", async () => {
    enableTauriRuntime();
    installHost(() => Promise.reject({ code: "PA_CLI_TIMEOUT" }));
    render(
      <QueryClientProvider client={createDesktopQueryClient()}>
        <DeliveryAcceptanceSection />
      </QueryClientProvider>,
    );

    expect(
      await screen.findByTestId("pa-acceptance-rework-state-error"),
    ).toHaveTextContent("PA_CLI_TIMEOUT");
    expect(screen.getByTestId("pa-delivery-acceptance-deliverables")).toBeInTheDocument();
    expect(screen.queryByTestId("pa-acceptance-rework-final-verdict")).toBeNull();
  });

  it("shows an invalid rework payload as fail-closed instead of a pass", async () => {
    enableTauriRuntime();
    installHost(
      mutate((draft) => {
        draft.items[0]!.retests[0]!.regressionRuns = [];
      }),
    );
    render(
      <QueryClientProvider client={createDesktopQueryClient()}>
        <DeliveryAcceptanceSection />
      </QueryClientProvider>,
    );

    expect(
      await screen.findByTestId("pa-acceptance-rework-invalid"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("pa-acceptance-rework-final-verdict")).toBeNull();
    expect(screen.queryByTestId("pa-acceptance-rework-item-rework-audio-sync")).toBeNull();
  });
});

describe("F2 TS/Rust/PA contract", () => {
  it("keeps pa_acceptance_rework read-only and registered on all three layers", () => {
    expect(IPC_COMMAND_NAMES).toContain("pa_acceptance_rework");
    expect(MUTATION_IPC_COMMANDS).not.toContain("pa_acceptance_rework");
    const lib = readFileSync(resolve(DESKTOP_ROOT, "src-tauri", "src", "lib.rs"), "utf8");
    const paClient = readFileSync(
      resolve(DESKTOP_ROOT, "src-tauri", "src", "pa_client.rs"),
      "utf8",
    );
    const rustValidator = readFileSync(
      resolve(DESKTOP_ROOT, "src-tauri", "src", "acceptance_rework.rs"),
      "utf8",
    );
    expect(lib).toContain("pa_acceptance_rework");
    expect(paClient).toContain("\"acceptanceRework\"");
    expect(paClient).toContain("validate_rework_tracking_response");
    expect(rustValidator).toContain("pub fn validate_rework_tracking_response");
    expect(rustValidator).toContain("pub const REWORK_SCHEMA");
    expect(rustValidator).toContain("\"pa-rework-tracking/v1\"");
    const paTracking = readFileSync(
      resolve(REPO_ROOT, "apps", "personal-agent", "src", "rework-tracking.ts"),
      "utf8",
    );
    const paStore = readFileSync(
      resolve(REPO_ROOT, "apps", "personal-agent", "src", "store.ts"),
      "utf8",
    );
    const paCommands = readFileSync(
      resolve(REPO_ROOT, "apps", "personal-agent", "src", "commands.ts"),
      "utf8",
    );
    expect(paTracking).toContain("pa-rework-tracking/v1");
    expect(paStore).toContain("acceptanceRework(");
    expect(paStore).toContain("reworkVersion");
    expect(paCommands).toContain("\"acceptanceRework\"");
  });
});
