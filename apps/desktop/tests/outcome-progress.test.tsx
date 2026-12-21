import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  IPC_COMMAND_NAMES,
  MUTATION_IPC_COMMANDS,
  describeIpcError,
  hostUnavailableView,
  presentIpcError,
  type PaOutcomeProgressDto,
} from "../src/ipc";
import { createDesktopQueryClient } from "../src/store/queryClient";
import { INITIAL_WORKBENCH_STATE, useWorkbenchStore } from "../src/store/workbenchStore";
import OverviewSection, { OverviewView } from "../src/views/OverviewView";
import OutcomeProgressSection, {
  OutcomeProgressCard,
  OutcomeProgressView,
} from "../src/views/OutcomeProgressView";
import { ProjectsView } from "../src/views/ProjectsView";
import {
  HOST_STATUS,
  PA_OUTCOME_PROGRESS,
  PA_OUTCOME_PROGRESS_REOPENED,
} from "./fixtures/viewFixtures";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const LIB_RS = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "src-tauri",
  "src",
  "lib.rs",
);
const PA_CLIENT_RS = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "src-tauri",
  "src",
  "pa_client.rs",
);

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ = {};
}

function installHost(
  outcome: unknown | (() => unknown) = PA_OUTCOME_PROGRESS,
): void {
  invokeMock.mockImplementation((command: string) => {
    switch (command) {
      case "desktop_get_status":
        return Promise.resolve(HOST_STATUS);
      case "pa_outcome_progress":
        return Promise.resolve(typeof outcome === "function" ? outcome() : outcome);
      default:
        return Promise.reject(new Error(`unexpected command: ${command}`));
    }
  });
}

interface MutableOutcomeStage {
  label: string;
  evidenceCounts: Record<string, number>;
}

interface MutableOutcomeItem {
  id: string;
  acceptanceState: string;
  acceptanceLabel: string;
  developmentStatus: string;
  changedAt?: string;
  latestAttempt?: number | null;
  reopenCount?: number;
  lastReopenedAt?: string | null;
  reopens?: Array<{ attempt: number; verifiedAt: string }>;
}

interface MutableOutcome {
  schema: string;
  origin: string;
  stages: MutableOutcomeStage[];
  finalResult: { verdict: string; verdictLabel: string; blocked: boolean };
  items: MutableOutcomeItem[];
  reopenHistory: Array<Record<string, unknown>>;
  exceptions: Array<{ kind: string; identity: string; message: string }>;
  counts: { acceptancePassed: number };
}

function mutateOutcome(mutate: (draft: MutableOutcome) => void): unknown {
  const draft = JSON.parse(JSON.stringify(PA_OUTCOME_PROGRESS)) as MutableOutcome;
  mutate(draft);
  return draft;
}

const EMPTY_UNKNOWN: PaOutcomeProgressDto = {
  schema: "pa-outcome-progress/v1",
  origin: "unknown",
  scopeProjectId: null,
  stages: [
    {
      id: "accepted",
      label: "已接手",
      numerator: 0,
      denominator: 0,
      evidenceStatus: "unknown",
      evidenceLabel: "未知",
      evidenceCounts: { valid: 0, missing: 0, expired: 0, untested: 0, failed: 0, unreachable: 0, unknown: 0 },
      changedAt: null,
      verdict: null,
      verdictLabel: null,
    },
    {
      id: "development",
      label: "开发进度",
      numerator: 0,
      denominator: 0,
      evidenceStatus: "unknown",
      evidenceLabel: "未知",
      evidenceCounts: { valid: 0, missing: 0, expired: 0, untested: 0, failed: 0, unreachable: 0, unknown: 0 },
      changedAt: null,
      verdict: null,
      verdictLabel: null,
    },
    {
      id: "acceptance",
      label: "验收进度",
      numerator: 0,
      denominator: 0,
      evidenceStatus: "unknown",
      evidenceLabel: "未知",
      evidenceCounts: { valid: 0, missing: 0, expired: 0, untested: 0, failed: 0, unreachable: 0, unknown: 0 },
      changedAt: null,
      verdict: null,
      verdictLabel: null,
    },
    {
      id: "final",
      label: "最终结果",
      numerator: 0,
      denominator: 0,
      evidenceStatus: "unknown",
      evidenceLabel: "未知",
      evidenceCounts: { valid: 0, missing: 0, expired: 0, untested: 0, failed: 0, unreachable: 0, unknown: 0 },
      changedAt: null,
      verdict: "unknown",
      verdictLabel: "未知（数据不可信，不判通过）",
    },
  ],
  finalResult: {
    verdict: "unknown",
    verdictLabel: "未知（数据不可信，不判通过）",
    numerator: 0,
    denominator: 0,
    blocked: true,
    reopenedCount: 0,
    changedAt: null,
  },
  items: [],
  reopenHistory: [],
  counts: { items: 0, accepted: 0, developmentDone: 0, acceptancePassed: 0, reopened: 0 },
  exceptions: [],
};

beforeEach(() => {
  invokeMock.mockReset();
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("OutcomeProgressView", () => {
  it("renders four independent stages and keeps untested/expired items in the denominator", () => {
    render(<OutcomeProgressView state={{ status: "ok", data: PA_OUTCOME_PROGRESS }} />);

    expect(screen.getByTestId("pa-outcome-progress-origin")).toHaveTextContent("合成数据");
    expect(screen.getByTestId("pa-outcome-progress-note")).toHaveTextContent("工单关闭不代表验收通过");
    expect(screen.getByTestId("pa-outcome-progress-stage-accepted")).toHaveTextContent("已接手");
    expect(screen.getByTestId("pa-outcome-progress-stage-development")).toHaveTextContent("开发进度");
    expect(screen.getByTestId("pa-outcome-progress-stage-acceptance")).toHaveTextContent("验收进度");
    expect(screen.getByTestId("pa-outcome-progress-stage-final")).toHaveTextContent("最终结果");

    expect(screen.getByTestId("pa-outcome-progress-stage-accepted-fraction")).toHaveTextContent("4 / 4");
    expect(screen.getByTestId("pa-outcome-progress-stage-development-fraction")).toHaveTextContent("4 / 4");
    expect(screen.getByTestId("pa-outcome-progress-stage-acceptance-fraction")).toHaveTextContent("2 / 4");
    expect(screen.getByTestId("pa-outcome-progress-stage-final-fraction")).toHaveTextContent("2 / 4");
    expect(screen.getByTestId("pa-outcome-progress-stage-acceptance-evidence")).toHaveTextContent(
      "已失效（expired）",
    );
    expect(screen.getByTestId("pa-outcome-progress-stage-final-changed-at")).toHaveTextContent(
      "2026-12-21T04:00:00Z",
    );
    expect(screen.getByTestId("pa-outcome-progress-final-verdict")).toHaveTextContent(
      "进行中（未全部验收通过）",
    );
    expect(screen.getByTestId("pa-outcome-progress-final-verdict")).not.toHaveTextContent("通过（passed）");

    const itemC = screen.getByTestId("pa-outcome-progress-item-item-c");
    expect(itemC).toHaveTextContent("真机验证尚未执行");
    expect(screen.getByTestId("pa-outcome-progress-item-item-c-evidence")).toHaveTextContent("未测（untested）");
    expect(screen.getByTestId("pa-outcome-progress-item-item-c-acceptance")).toHaveTextContent("待验收");
    expect(screen.getByTestId("pa-outcome-progress-item-item-c-development")).toHaveTextContent(
      "closed（计入开发完成）",
    );
    const itemD = screen.getByTestId("pa-outcome-progress-item-item-d");
    expect(itemD).toHaveTextContent("验证证据已失效");
    expect(screen.getByTestId("pa-outcome-progress-item-item-d-evidence")).toHaveTextContent(
      "已失效（expired）",
    );
    expect(screen.getByTestId("pa-outcome-progress-item-item-b-acceptance")).toHaveTextContent("通过");
    expect(screen.getByTestId("pa-outcome-progress-reopen-history-empty")).toHaveTextContent(
      "暂无复验失败重开记录",
    );
    expect(screen.getByTestId("pa-outcome-progress-exceptions-empty")).toHaveTextContent("无数据异常");
  });

  it("shows reopened items and reopen history after a failed re-verification", () => {
    render(
      <OutcomeProgressView state={{ status: "ok", data: PA_OUTCOME_PROGRESS_REOPENED }} />,
    );

    expect(screen.getByTestId("pa-outcome-progress-stage-acceptance-fraction")).toHaveTextContent("0 / 1");
    expect(screen.getByTestId("pa-outcome-progress-final-verdict")).toHaveTextContent(
      "已重新打开（复验失败待处理）",
    );
    expect(screen.getByTestId("pa-outcome-progress-reopened-item-a")).toHaveTextContent(
      "已重新打开（复验失败待处理）",
    );
    expect(screen.getByTestId("pa-outcome-progress-reopened-item-a")).toHaveTextContent("重开次数=1");
    expect(screen.getByTestId("pa-outcome-progress-reopens-item-a")).toHaveTextContent(
      "复验 attempt=2 失败",
    );
    expect(screen.getByTestId("pa-outcome-progress-reopen-history")).toHaveTextContent(
      "item-a · attempt=2",
    );
  });

  it("accepts a recovered passed item with preserved reopen history and offset timestamps", () => {
    const verifiedAt = "2026-12-21T05:00:00+08:00";
    const changedAt = "2026-12-21T06:00:00.500+08:00";
    const recovered = JSON.parse(JSON.stringify(PA_OUTCOME_PROGRESS_REOPENED)) as {
      stages: Array<{
        numerator: number;
        changedAt: string | null;
        verdict: string | null;
        verdictLabel: string | null;
      }>;
      finalResult: {
        verdict: string;
        verdictLabel: string;
        numerator: number;
        reopenedCount: number;
        changedAt: string | null;
      };
      items: Array<{
        acceptanceState: string;
        acceptanceLabel: string;
        latestAttempt: number | null;
        changedAt: string;
        lastReopenedAt: string | null;
        reopens: Array<{ attempt: number; verifiedAt: string }>;
      }>;
      reopenHistory: Array<{ itemId: string; attempt: number; verifiedAt: string }>;
      counts: { acceptancePassed: number; reopened: number };
    };
    recovered.items[0]!.acceptanceState = "passed";
    recovered.items[0]!.acceptanceLabel = "通过";
    recovered.items[0]!.latestAttempt = 3;
    recovered.items[0]!.changedAt = changedAt;
    recovered.items[0]!.lastReopenedAt = verifiedAt;
    recovered.items[0]!.reopens = [{ attempt: 2, verifiedAt }];
    recovered.reopenHistory = [{ itemId: "item-a", attempt: 2, verifiedAt }];
    recovered.stages[2]!.numerator = 1;
    recovered.stages[2]!.changedAt = changedAt;
    recovered.stages[3]!.numerator = 1;
    recovered.stages[3]!.changedAt = changedAt;
    recovered.stages[3]!.verdict = "passed";
    recovered.stages[3]!.verdictLabel = "通过";
    recovered.finalResult.verdict = "passed";
    recovered.finalResult.verdictLabel = "通过";
    recovered.finalResult.numerator = 1;
    recovered.finalResult.reopenedCount = 0;
    recovered.finalResult.changedAt = changedAt;
    recovered.counts.acceptancePassed = 1;
    recovered.counts.reopened = 0;

    render(
      <OutcomeProgressView
        state={{ status: "ok", data: recovered as unknown as PaOutcomeProgressDto }}
      />,
    );

    expect(screen.getByTestId("pa-outcome-progress-final-verdict")).toHaveTextContent("通过（passed）");
    expect(screen.getByTestId("pa-outcome-progress-item-item-a-acceptance")).toHaveTextContent(
      "通过（passed）",
    );
    expect(screen.getByTestId("pa-outcome-progress-item-item-a-acceptance")).toHaveTextContent(
      "最新复验轮次=3",
    );
    expect(screen.queryByTestId("pa-outcome-progress-reopened-item-a")).not.toBeInTheDocument();
    expect(screen.getByTestId("pa-outcome-progress-reopen-history")).toHaveTextContent(
      "item-a · attempt=2",
    );
  });

  it("renders an honest empty unknown snapshot without passing it", () => {
    render(<OutcomeProgressView state={{ status: "ok", data: EMPTY_UNKNOWN }} />);

    expect(screen.getByTestId("pa-outcome-progress-items-empty")).toHaveTextContent("暂无验收项");
    expect(screen.getByTestId("pa-outcome-progress-final-verdict")).toHaveTextContent(
      "未知（数据不可信，不判通过）",
    );
    expect(screen.getByTestId("pa-outcome-progress-stage-final")).toHaveTextContent("0 / 0");
  });

  it("fails closed on malformed or contradictory payloads", () => {
    const onRetry = vi.fn();
    const malformedPayloads: readonly unknown[] = [
      null,
      { schema: "pa-outcome-progress/v1" },
      mutateOutcome((draft) => {
        draft.schema = "pa-outcome-progress/v2";
      }),
      mutateOutcome((draft) => {
        draft.origin = "forged";
      }),
      mutateOutcome((draft) => {
        draft.stages.splice(1, 1);
      }),
      mutateOutcome((draft) => {
        draft.stages[2]!.label = "验收通过";
      }),
      mutateOutcome((draft) => {
        draft.stages[2]!.evidenceCounts.valid = 3;
      }),
      mutateOutcome((draft) => {
        draft.stages[2]!.evidenceCounts = {
          valid: 3,
          missing: 0,
          expired: 1,
          untested: 0,
          failed: 0,
          unreachable: 0,
          unknown: 0,
        };
      }),
      mutateOutcome((draft) => {
        draft.counts.acceptancePassed = 3;
      }),
      mutateOutcome((draft) => {
        draft.finalResult.verdict = "passed";
        draft.finalResult.verdictLabel = "通过";
      }),
      mutateOutcome((draft) => {
        draft.finalResult.blocked = true;
      }),
      mutateOutcome((draft) => {
        const item = draft.items.find((entry) => entry.id === "item-d")!;
        item.acceptanceState = "passed";
        item.acceptanceLabel = "通过";
      }),
      mutateOutcome((draft) => {
        const item = draft.items.find((entry) => entry.id === "item-c")!;
        item.developmentStatus = "open";
      }),
      mutateOutcome((draft) => {
        const item = draft.items.find((entry) => entry.id === "item-a")!;
        item.acceptanceState = "reopened";
        item.acceptanceLabel = "已重新打开（待复验）";
      }),
      mutateOutcome((draft) => {
        draft.items[1]!.id = draft.items[0]!.id;
      }),
      mutateOutcome((draft) => {
        delete draft.items[0]!.changedAt;
      }),
      mutateOutcome((draft) => {
        draft.reopenHistory = [{ itemId: "item-a", attempt: 2, verifiedAt: "2026-12-21T05:00:00Z" }];
      }),
      mutateOutcome((draft) => {
        draft.exceptions = [{ kind: "made_up", identity: "x", message: "y" }];
      }),
      mutateOutcome((draft) => {
        const item = draft.items.find((entry) => entry.id === "item-a")!;
        item.latestAttempt = 1;
        item.reopenCount = 1;
        item.lastReopenedAt = "2026-12-21T05:00:00Z";
        item.reopens = [{ attempt: 1, verifiedAt: "2026-12-21T05:00:00Z" }];
        draft.reopenHistory = [{ itemId: "item-a", attempt: 1, verifiedAt: "2026-12-21T05:00:00Z" }];
      }),
      mutateOutcome((draft) => {
        const item = draft.items.find((entry) => entry.id === "item-c")!;
        item.changedAt = "2026-13-45T25:61:61Z";
      }),
      mutateOutcome((draft) => {
        const item = draft.items.find((entry) => entry.id === "item-c")!;
        item.changedAt = "2026-12-21T04:00:00+24:00";
      }),
    ];
    const { rerender } = render(
      <OutcomeProgressView
        state={{ status: "ok", data: malformedPayloads[0] as PaOutcomeProgressDto }}
        onRetry={onRetry}
      />,
    );
    for (const payload of malformedPayloads) {
      rerender(
        <OutcomeProgressView
          state={{ status: "ok", data: payload as PaOutcomeProgressDto }}
          onRetry={onRetry}
        />,
      );
      expect(screen.getByTestId("pa-outcome-progress-invalid")).toHaveTextContent("fail-closed");
      expect(screen.queryByTestId("pa-outcome-progress-stages")).not.toBeInTheDocument();
    }
    screen.getByTestId("pa-outcome-progress-invalid-retry").click();
    expect(onRetry).toHaveBeenCalledTimes(1);

    rerender(<OutcomeProgressView state={{ status: "loading" }} onRetry={onRetry} />);
    expect(screen.getByTestId("pa-outcome-progress-state-loading")).toHaveTextContent("加载中");

    rerender(
      <OutcomeProgressView
        state={{ status: "offline", presentation: presentIpcError(hostUnavailableView()) }}
      />,
    );
    expect(screen.getByTestId("pa-outcome-progress-state-offline")).toHaveTextContent(
      "RENDERER_HOST_UNAVAILABLE",
    );

    rerender(
      <OutcomeProgressView
        state={{ status: "error", presentation: describeIpcError({ code: "PA_CLI_TIMEOUT" }) }}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByTestId("pa-outcome-progress-state-code")).toHaveTextContent(
      "PA_CLI_TIMEOUT",
    );
    expect(screen.getByTestId("pa-outcome-progress-state-retry")).toBeInTheDocument();
  });

  it("renders the read-only B3 card from both overview and projects views", () => {
    const { rerender } = render(
      <OverviewView
        hostState={{ status: "ok", data: HOST_STATUS }}
        reachability={[]}
        recentErrors={[]}
        offline={false}
        outcomeState={{ status: "ok", data: PA_OUTCOME_PROGRESS }}
      />,
    );
    expect(screen.getByTestId("overview-outcome-progress")).toHaveTextContent("按结果看进度");
    expect(screen.getByTestId("overview-outcome-progress")).toHaveTextContent("2 / 4");

    rerender(
      <ProjectsView
        projectsState={{ status: "ok", data: { projects: [] } }}
        selectedScope={null}
        onSelectProject={() => undefined}
        pipelinesState={{ status: "idle", reason: "未选择项目" }}
        outcomeState={{ status: "ok", data: PA_OUTCOME_PROGRESS }}
      />,
    );
    expect(screen.getByTestId("projects-outcome-progress")).toHaveTextContent("按结果看进度");
    expect(screen.getByTestId("projects-outcome-progress")).toHaveTextContent("未测");
  });

  it("renders the card with loading/error states through a reusable container", () => {
    const { rerender } = render(
      <OutcomeProgressCard state={{ status: "loading" }} testId="custom-outcome-card" />,
    );
    expect(screen.getByTestId("custom-outcome-card")).toBeInTheDocument();
    expect(screen.getByTestId("pa-outcome-progress-state-loading")).toBeInTheDocument();

    rerender(
      <OutcomeProgressCard
        state={{ status: "error", presentation: describeIpcError({ code: "PA_CLI_TIMEOUT" }) }}
        testId="custom-outcome-card"
      />,
    );
    expect(screen.getByTestId("pa-outcome-progress-state-code")).toHaveTextContent("PA_CLI_TIMEOUT");
  });
});

describe("OutcomeProgressSection wiring", () => {
  it("loads outcome progress through the registered read-only command", async () => {
    enableTauriRuntime();
    installHost();
    render(
      <QueryClientProvider client={createDesktopQueryClient()}>
        <OutcomeProgressSection />
      </QueryClientProvider>,
    );

    expect(
      await screen.findByTestId("pa-outcome-progress-item-item-c"),
    ).toBeInTheDocument();
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("pa_outcome_progress"));
    const commands = invokeMock.mock.calls.map(([command]) => command);
    expect(
      commands.every(
        (command) => !(MUTATION_IPC_COMMANDS as readonly string[]).includes(command as string),
      ),
    ).toBe(true);
  });

  it("surfaces an IPC failure without fabricating outcome progress", async () => {
    enableTauriRuntime();
    invokeMock.mockImplementation((command: string) => {
      if (command === "desktop_get_status") return Promise.resolve(HOST_STATUS);
      if (command === "pa_outcome_progress") return Promise.reject({ code: "PA_CLI_TIMEOUT" });
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });
    render(
      <QueryClientProvider client={createDesktopQueryClient()}>
        <OutcomeProgressSection />
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("pa-outcome-progress-state-error")).toHaveTextContent(
      "PA_CLI_TIMEOUT",
    );
    expect(screen.queryByTestId("pa-outcome-progress-stages")).not.toBeInTheDocument();
  });

  it("loads outcome progress on the overview section", async () => {
    enableTauriRuntime();
    invokeMock.mockImplementation((command: string) => {
      switch (command) {
        case "desktop_get_status":
          return Promise.resolve(HOST_STATUS);
        case "pa_get_brief":
          return Promise.resolve({ sequence: 1, goals: [], decisions: [], tasks: [] });
        case "pa_get_operating_view":
          return Promise.reject(new Error("not needed"));
        case "pa_outcome_progress":
          return Promise.resolve(PA_OUTCOME_PROGRESS);
        case "pa_get_projects":
          return Promise.resolve({ projects: [] });
        case "ad_probe_hub":
          return Promise.resolve({
            baseUrl: "http://127.0.0.1:8765",
            endpointId: "ep-1",
            schemaVersion: 1,
            tokenPresent: true,
          });
        case "desktop_get_db_status":
          return Promise.resolve({ userVersion: 1, supportedSchemaVersion: 1 });
        default:
          return Promise.reject(new Error(`unexpected command: ${command}`));
      }
    });
    render(
      <QueryClientProvider client={createDesktopQueryClient()}>
        <OverviewSection />
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId("overview-outcome-progress")).toHaveTextContent("验收进度"),
    );
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("pa_outcome_progress"));
  });
});

describe("B3 TS/Rust contract", () => {
  it("keeps pa_outcome_progress read-only and registered on both sides", () => {
    expect(IPC_COMMAND_NAMES).toContain("pa_outcome_progress");
    expect(MUTATION_IPC_COMMANDS).not.toContain("pa_outcome_progress");
    const lib = readFileSync(LIB_RS, "utf8");
    const paClient = readFileSync(PA_CLIENT_RS, "utf8");
    expect(lib).toContain("pa_outcome_progress");
    expect(paClient).toContain("\"outcomeProgress\"");
    expect(paClient).toContain("\"pa-outcome-progress/v1\"");
  });

  it("uses the documented wire shape in the shared fixture", () => {
    const raw = PA_OUTCOME_PROGRESS;
    expect(Object.keys(raw).sort()).toEqual(
      [
        "schema",
        "origin",
        "scopeProjectId",
        "stages",
        "finalResult",
        "items",
        "reopenHistory",
        "counts",
        "exceptions",
      ].sort(),
    );
    expect(raw.stages.map((stage) => stage.id)).toEqual([
      "accepted",
      "development",
      "acceptance",
      "final",
    ]);
    expect(raw.items.every((item) => item.developmentStatus === "closed")).toBe(true);
    expect(raw.counts.acceptancePassed).toBe(2);
    expect(raw.counts.items).toBe(4);
    expect(raw.items.map((item) => item.id)).toEqual([
      "item-a",
      "item-b",
      "item-c",
      "item-d",
    ]);
  });
});
