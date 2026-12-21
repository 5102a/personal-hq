import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  IPC_COMMAND_NAMES,
  MUTATION_IPC_COMMANDS,
  describeIpcError,
  type PaChangeBriefingDto,
  type PaChangeBriefingDto as BriefingDto,
} from "../src/ipc";
import { NAV_SECTIONS } from "../src/layout/navSections";
import { createDesktopQueryClient } from "../src/store/queryClient";
import { INITIAL_WORKBENCH_STATE, useWorkbenchStore } from "../src/store/workbenchStore";
import ChangeBriefingSection, { ChangeBriefingView } from "../src/views/ChangeBriefingView";
import { readChangeBriefing } from "../src/views/changeBriefingModel";
import { HOST_STATUS, PA_CHANGE_BRIEFING } from "./fixtures/viewFixtures";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

type Mutable<T> = {
  -readonly [K in keyof T]: T[K] extends readonly (infer U)[]
    ? Array<Mutable<U>>
    : T[K] extends object
      ? Mutable<T[K]>
      : T[K];
};

function cloneFixture(): Mutable<BriefingDto> {
  return JSON.parse(JSON.stringify(PA_CHANGE_BRIEFING)) as Mutable<BriefingDto>;
}

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ = {};
}

function installHost(
  payload: unknown | (() => unknown) = PA_CHANGE_BRIEFING,
): void {
  invokeMock.mockImplementation((command: string) => {
    switch (command) {
      case "desktop_get_status":
        return Promise.resolve(HOST_STATUS);
      case "pa_change_briefing":
        return Promise.resolve(typeof payload === "function" ? payload() : payload);
      default:
        return Promise.reject(new Error(`unexpected command: ${command}`));
    }
  });
}

function renderSection() {
  const client = createDesktopQueryClient();
  return render(
    <QueryClientProvider client={client}>
      <ChangeBriefingSection />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  invokeMock.mockReset();
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("change briefing model", () => {
  it("accepts the PA-derived fixture and rejects every tampered derivation", () => {
    expect(readChangeBriefing(PA_CHANGE_BRIEFING)).not.toBeNull();
    expect(readChangeBriefing(PA_CHANGE_BRIEFING)?.briefings[1].entries).toHaveLength(3);

    const mutants: Array<(value: Mutable<BriefingDto>) => void> = [
      (view) => {
        view.briefings[1].entries[0].sourceSha256 = "0".repeat(64);
      },
      (view) => {
        view.briefings[1].entries[0].sourceTitle = "伪造成果标题";
      },
      (view) => {
        view.briefings[1].entries[2].firstSeenAt = "2026-12-21T00:30:00Z";
      },
      (view) => {
        view.briefings[1].entries[2].durationMs = 1;
      },
      (view) => {
        view.briefings[1].entries[2].eventRefs[0].sequence = 2;
      },
      (view) => {
        view.briefings[1].summary.unchangedCount = 4;
      },
      (view) => {
        view.briefings[0].summary.persistentBlockerCount = 0;
      },
      (view) => {
        view.counts.duplicateEvents = 0;
      },
      (view) => {
        view.counts.coveredDedupeKeys = 4;
      },
      (view) => {
        view.blocked = true;
      },
      (view) => {
        view.externalSend.sent = true;
      },
      (view) => {
        view.externalSend.localViewIsNotAuthorization = false;
      },
      (view) => {
        view.briefings[1].conditionKey = "f".repeat(64);
      },
      (view) => {
        view.briefings[1].sequence = 3;
      },
      (view) => {
        view.briefings[1].asOf = view.briefings[0].asOf;
      },
      (view) => {
        view.events[0].summary = "被篡改的事件摘要";
      },
      (view) => {
        view.events[0].status = "resolved";
      },
      (view) => {
        view.dedupe[0].duplicateCount = 1;
      },
      (view) => {
        (view as unknown as Record<string, unknown>).extra = true;
      },
      (view) => {
        view.briefings[0].entries = [];
      },
      (view) => {
        view.origin = "real";
      },
      (view) => {
        view.originEvidence.syntheticRecords = 0;
      },
      (view) => {
        view.originEvidence.syntheticRecords = 10;
      },
      (view) => {
        view.originEvidence.realRecords = 1;
      },
      (view) => {
        view.scopeProjectId = null;
      },
    ];
    for (const mutate of mutants) {
      const mutated = cloneFixture();
      mutate(mutated);
      expect(readChangeBriefing(mutated)).toBeNull();
    }

    const withSend = (
      patch: Record<string, unknown>,
    ): Record<string, unknown> => {
      const view = cloneFixture();
      const briefing = view.briefings[1];
      view.externalSend = {
        status: "awaiting_separate_authorization",
        sent: false,
        localViewIsNotAuthorization: true,
        approvalIsNotAcceptance: true,
        requestId: "send-1",
        briefingId: briefing.id,
        request: {
          object: "change_briefing.external_send",
          purpose: "external_share",
          scope: [briefing.projectId],
          environment: "production",
          permissions: ["external_send"],
          risk: "medium",
          conditionsSatisfied: ["local-review"],
          requestedAt: "2026-12-21T04:30:00Z",
        },
        decisionId: null,
        decisionSource: null,
        decisionStatus: null,
        approvalState: null,
        acceptanceState: null,
        matchOutcome: null,
        matchAction: "ask_user",
        ...patch,
      } as unknown as typeof view.externalSend;
      return view as unknown as Record<string, unknown>;
    };
    expect(readChangeBriefing(withSend({}))).not.toBeNull();
    const decisionFields = {
      decisionId: "dec-1",
      decisionSource: "user_explicit",
      decisionStatus: "active",
      approvalState: "approved",
      acceptanceState: "pending",
    };
    // Matching decisions are audit metadata only, never a granted send status.
    expect(
      readChangeBriefing(
        withSend({
          ...decisionFields,
          matchOutcome: "reuse",
          matchAction: "reuse",
          status: "awaiting_separate_authorization",
        }),
      ),
    ).not.toBeNull();
    for (const forged of [
      withSend({
        ...decisionFields,
        matchOutcome: "reuse",
        matchAction: "reuse",
        status: "authorized_not_sent",
      }),
      withSend({ ...decisionFields, acceptanceState: "accepted" }),
      withSend({ requestId: null }),
      withSend({
        decisionId: "dec-rej",
        decisionSource: "rejection",
        decisionStatus: "rejected",
        approvalState: "rejected",
        acceptanceState: "pending",
        matchOutcome: "rejected",
        matchAction: "ask_user",
        status: "awaiting_separate_authorization",
      }),
      withSend({
        decisionId: "dec-rej",
        decisionSource: "rejection",
        decisionStatus: "active",
        approvalState: "approved",
        acceptanceState: "pending",
        matchOutcome: "rejected",
        matchAction: "ask_user",
        status: "rejected",
      }),
    ]) {
      expect(readChangeBriefing(forged)).toBeNull();
    }
    expect(
      readChangeBriefing(
        withSend({
          decisionId: "dec-rej",
          decisionSource: "rejection",
          decisionStatus: "rejected",
          approvalState: "rejected",
          acceptanceState: "pending",
          matchOutcome: "rejected",
          matchAction: "ask_user",
          status: "rejected",
        }),
      ),
    ).not.toBeNull();

    const blocked: Record<string, unknown> = {
      schema: "pa-change-briefing/v1",
      origin: "synthetic",
      originEvidence: { syntheticRecords: 1, realRecords: 0 },
      scopeProjectId: "project-hq",
      blocked: true,
      briefings: [],
      sources: [],
      events: [],
      dedupe: [],
      externalSend: null,
      counts: {
        briefings: 0,
        sources: 0,
        rawEvents: 0,
        uniqueEvents: 0,
        duplicateEvents: 0,
        dedupeKeys: 0,
        coveredDedupeKeys: 0,
        newEntries: 0,
        changedEntries: 0,
        persistentBlockerEntries: 0,
        exceptions: 0,
      },
      exceptions: [{ kind: "conflicting_event", identity: "event-1", message: "同一去重键内容矛盾" }],
    };
    expect(readChangeBriefing(blocked)).not.toBeNull();
    expect(readChangeBriefing({ ...blocked, exceptions: [] })).toBeNull();
    expect(readChangeBriefing({ ...blocked, briefings: [PA_CHANGE_BRIEFING.briefings[0]] })).toBeNull();

    const empty = {
      schema: "pa-change-briefing/v1",
      origin: "unknown",
      originEvidence: { syntheticRecords: 0, realRecords: 0 },
      scopeProjectId: null,
      blocked: false,
      briefings: [],
      sources: [],
      events: [],
      dedupe: [],
      externalSend: {
        status: "not_requested",
        sent: false,
        localViewIsNotAuthorization: true,
        approvalIsNotAcceptance: true,
        requestId: null,
        briefingId: null,
        request: null,
        decisionId: null,
        decisionSource: null,
        decisionStatus: null,
        approvalState: null,
        acceptanceState: null,
        matchOutcome: null,
        matchAction: null,
      },
      counts: blocked.counts,
      exceptions: [],
    };
    expect(readChangeBriefing(empty)).not.toBeNull();
    expect(readChangeBriefing({ ...empty, scopeProjectId: "project-hq" })).toBeNull();
  });
});

describe("ChangeBriefingView", () => {
  it("renders incremental entries, persistent blocker duration, dedupe ledger and non-sending external status", () => {
    render(<ChangeBriefingView state={{ status: "ok", data: PA_CHANGE_BRIEFING }} />);

    expect(screen.getByTestId("pa-change-briefing-origin")).toHaveTextContent("合成数据");
    expect(screen.getByTestId("pa-change-briefing-count-duplicateEvents")).toHaveTextContent("1");
    expect(screen.getByTestId("pa-change-briefing-count-newEntries")).toHaveTextContent("2");
    expect(screen.getByTestId("pa-change-briefing-count-persistentBlockerEntries")).toHaveTextContent(
      "2",
    );

    expect(screen.getByTestId("pa-change-briefing-run-summary-brief-2")).toHaveTextContent(
      "新增 2 · 变化 0 · 未解除阻塞持续 1 · 未变化 1",
    );
    expect(screen.getByTestId("pa-change-briefing-run-baseline-brief-1")).toHaveTextContent(
      "基线：事项 1 · 阻塞 1",
    );

    const newDeliverable = screen.getByTestId("pa-change-briefing-entry-brief-2-src-c");
    expect(newDeliverable).toHaveTextContent("新增");
    expect(newDeliverable).toHaveTextContent("交付 C");
    expect(newDeliverable).toHaveTextContent("之后：状态=completed");

    const newBlocker = screen.getByTestId("pa-change-briefing-entry-brief-2-src-d");
    expect(newBlocker).toHaveTextContent("新增");
    expect(newBlocker).toHaveTextContent("新阻塞 D");
    expect(newBlocker).toHaveTextContent("不再标记持续时长");
    expect(
      screen.queryByTestId("pa-change-briefing-entry-brief-2-src-d-duration"),
    ).toBeNull();

    const persistent = screen.getByTestId("pa-change-briefing-entry-brief-2-src-b");
    expect(persistent).toHaveTextContent("未解除阻塞（持续）");
    expect(persistent).toHaveTextContent("字段变化：无字段变化");
    expect(screen.getByTestId("pa-change-briefing-entry-brief-2-src-b-first-seen")).toHaveTextContent(
      "2026-12-21T00:00:00Z",
    );
    expect(screen.getByTestId("pa-change-briefing-entry-brief-2-src-b-duration")).toHaveTextContent(
      "4 小时",
    );

    expect(screen.getByTestId("pa-change-briefing-dedupe-key-d-1")).toHaveTextContent(
      "重复去重 1 条",
    );
    expect(screen.getByTestId("pa-change-briefing-dedupe-key-b-1")).toHaveTextContent(
      "brief-1#1",
    );
    expect(screen.getByTestId("pa-change-briefing-dedupe-key-a-1")).toHaveTextContent(
      "未纳入任何简报",
    );

    expect(screen.getByTestId("pa-change-briefing-external-send-status")).toHaveTextContent(
      "未请求外发",
    );
    expect(screen.getByTestId("pa-change-briefing-external-send-status")).toHaveTextContent(
      "已发送=false",
    );
    expect(screen.getByTestId("pa-change-briefing-external-send-note")).toHaveTextContent(
      "不代表外发授权",
    );
    expect(screen.getByTestId("pa-change-briefing-exceptions-empty")).toHaveTextContent("无异常");
  });

  it("fails closed on tampered payloads without rendering entries", () => {
    const tampered = cloneFixture();
    tampered.briefings[1].entries[0].sourceTitle = "伪造成果标题";
    render(
      <ChangeBriefingView
        state={{ status: "ok", data: tampered as unknown as PaChangeBriefingDto }}
        onRetry={() => undefined}
      />,
    );
    expect(screen.getByTestId("pa-change-briefing-invalid")).toBeInTheDocument();
    expect(screen.getByTestId("pa-change-briefing-invalid-retry")).toBeInTheDocument();
    expect(screen.queryByTestId("pa-change-briefing-entry-brief-2-src-c")).toBeNull();
    expect(screen.queryByTestId("pa-change-briefing-dedupe")).toBeNull();
  });

  it("renders blocked views with exceptions only", () => {
    const blocked: PaChangeBriefingDto = {
      schema: "pa-change-briefing/v1",
      origin: "synthetic",
      originEvidence: { syntheticRecords: 1, realRecords: 0 },
      scopeProjectId: "project-hq",
      blocked: true,
      briefings: [],
      sources: [],
      events: [],
      dedupe: [],
      externalSend: null,
      counts: {
        briefings: 0,
        sources: 0,
        rawEvents: 0,
        uniqueEvents: 0,
        duplicateEvents: 0,
        dedupeKeys: 0,
        coveredDedupeKeys: 0,
        newEntries: 0,
        changedEntries: 0,
        persistentBlockerEntries: 0,
        exceptions: 0,
      },
      exceptions: [{ kind: "conflicting_event", identity: "event-1", message: "同一去重键内容矛盾" }],
    };
    render(<ChangeBriefingView state={{ status: "ok", data: blocked }} />);
    expect(screen.getByTestId("pa-change-briefing-blocked")).toBeInTheDocument();
    expect(screen.getByTestId("pa-change-briefing-exception-0")).toHaveTextContent(
      "同一去重键内容矛盾",
    );
    expect(screen.queryByTestId("pa-change-briefing-run-brief-1")).toBeNull();
    expect(screen.getByTestId("pa-change-briefing-external-send")).toHaveTextContent("已阻断");
  });

  it("renders error states through the shared state panel", () => {
    render(
      <ChangeBriefingView
        state={{
          status: "error",
          presentation: describeIpcError({ code: "PA_CLI_TIMEOUT" }),
        }}
        onRetry={() => undefined}
      />,
    );
    expect(screen.getByTestId("pa-change-briefing-state-error")).toBeInTheDocument();
    expect(screen.queryByTestId("pa-change-briefing-run-brief-1")).toBeNull();
  });
});

describe("ChangeBriefingSection wiring", () => {
  it("is a registered read-only section invoking only pa_change_briefing", async () => {
    expect(NAV_SECTIONS.map((section) => section.id)).toContain("briefing");
    expect(IPC_COMMAND_NAMES as readonly string[]).toContain("pa_change_briefing");
    expect(MUTATION_IPC_COMMANDS as readonly string[]).not.toContain("pa_change_briefing");

    enableTauriRuntime();
    installHost();
    renderSection();
    await waitFor(() => {
      expect(screen.getByTestId("pa-change-briefing-run-brief-1")).toBeInTheDocument();
    });
    const called = invokeMock.mock.calls.map((call) => call[0] as string);
    expect(called).toContain("pa_change_briefing");
    expect(called.filter((name) => name === "pa_change_briefing")).toHaveLength(1);
    expect(called).not.toContain("pa_decision_inbox");
    expect(called.every((name) => (IPC_COMMAND_NAMES as readonly string[]).includes(name))).toBe(
      true,
    );
  });

  it("fails closed when the host returns a malformed payload", async () => {
    enableTauriRuntime();
    installHost(() => ({ schema: "pa-change-briefing/v1", blocked: false }));
    renderSection();
    await waitFor(() => {
      expect(screen.getByTestId("pa-change-briefing-invalid")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("pa-change-briefing-entry-brief-2-src-c")).toBeNull();
  });
});
