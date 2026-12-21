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
  hostUnavailableView,
  presentIpcError,
  type PaDecisionInboxDto,
} from "../src/ipc";
import { NAV_SECTIONS } from "../src/layout/navSections";
import { createDesktopQueryClient } from "../src/store/queryClient";
import { INITIAL_WORKBENCH_STATE, useWorkbenchStore } from "../src/store/workbenchStore";
import DecisionInboxSection, { DecisionInboxView } from "../src/views/DecisionInboxView";
import { HOST_STATUS, PA_DECISION_INBOX } from "./fixtures/viewFixtures";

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
const DECISION_INBOX_VIEW = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "src",
  "views",
  "DecisionInboxView.tsx",
);

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ = {};
}

function installHost(
  inbox: unknown | (() => unknown) = PA_DECISION_INBOX,
): void {
  invokeMock.mockImplementation((command: string) => {
    switch (command) {
      case "desktop_get_status":
        return Promise.resolve(HOST_STATUS);
      case "pa_decision_inbox":
        return Promise.resolve(typeof inbox === "function" ? inbox() : inbox);
      default:
        return Promise.reject(new Error(`unexpected command: ${command}`));
    }
  });
}

const EMPTY_INBOX: PaDecisionInboxDto = {
  schema: "pa-decision-inbox/v1",
  origin: "unknown",
  scopeProjectId: null,
  items: [],
  decisions: [],
  matches: [],
  counts: {
    items: 0,
    mustUserDecide: 0,
    awaitUserConfirmation: 0,
    autonomous: 0,
    blocking: 0,
    blocked: 0,
    pending: 0,
    unknown: 0,
    missing: 0,
    unreachable: 0,
    high: 0,
    medium: 0,
    low: 0,
    decisions: 0,
    activeDecisions: 0,
    revokedDecisions: 0,
    expiredDecisions: 0,
    rejectedDecisions: 0,
    consumedDecisions: 0,
    matches: 0,
    reusableMatches: 0,
    askUserMatches: 0,
    blockedMatches: 0,
  },
  exceptions: [],
};

beforeEach(() => {
  invokeMock.mockReset();
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("DecisionInboxView", () => {
  it("renders D1 groups, fail-closed states, safe plain-text locators and D2 decision history", () => {
    render(<DecisionInboxView state={{ status: "ok", data: PA_DECISION_INBOX }} />);

    expect(screen.getByTestId("pa-decision-inbox-origin")).toHaveTextContent("合成数据");
    expect(screen.getByTestId("pa-decision-inbox-count-items")).toHaveTextContent("5");
    expect(screen.getByTestId("pa-decision-inbox-count-mustUserDecide")).toHaveTextContent("3");
    expect(screen.getByTestId("pa-decision-inbox-count-awaitUserConfirmation")).toHaveTextContent(
      "1",
    );
    expect(screen.getByTestId("pa-decision-inbox-count-autonomous")).toHaveTextContent("1");
    expect(screen.getByTestId("pa-decision-inbox-count-blocked")).toHaveTextContent("4");
    expect(screen.getByTestId("pa-decision-inbox-counts-summary")).toHaveTextContent(
      "必须本人决定 3",
    );

    const mustGroup = screen.getByTestId("pa-decision-inbox-group-must_user_decide");
    expect(mustGroup).toHaveTextContent("发布演练需本人批准");
    expect(mustGroup).toHaveTextContent("构建阻塞：依赖缺失");
    expect(mustGroup).not.toHaveTextContent("常规重试无需打扰本人");
    const awaitGroup = screen.getByTestId("pa-decision-inbox-group-await_user_confirmation");
    expect(awaitGroup).toHaveTextContent("待确认：归档说明");
    const autonomousGroup = screen.getByTestId("pa-decision-inbox-group-autonomous");
    expect(autonomousGroup).toHaveTextContent("常规重试无需打扰本人");
    expect(autonomousGroup).not.toHaveTextContent("发布演练需本人批准");

    const blocker = screen.getByTestId("pa-decision-inbox-item-inbox-item-blocker");
    expect(blocker).toHaveTextContent("不可达（失联）");
    expect(blocker).toHaveTextContent("当前阻断=是（fail-closed）");
    expect(screen.getByTestId("pa-decision-inbox-item-state-inbox-item-unknown")).toHaveTextContent(
      "未知（待核对）",
    );
    expect(blocker.querySelector("a")).toBeNull();
    expect(blocker.querySelector("[href]")).toBeNull();

    const locator = screen.getByTestId("pa-decision-inbox-locator-inbox-item-approve");
    expect(locator.tagName).toBe("CODE");
    expect(locator).toHaveTextContent("synthetic://inbox/item-approve");

    expect(screen.getByTestId("pa-decision-inbox-decisions")).toHaveTextContent(
      "决定记录（append-only，可撤回/可消耗/可过期）",
    );
    expect(
      screen.getByTestId("pa-decision-inbox-decision-status-decision-revoked"),
    ).toHaveTextContent("已撤回");
    expect(
      screen.getByTestId("pa-decision-inbox-decision-status-decision-expired"),
    ).toHaveTextContent("已过期");
    expect(
      screen.getByTestId("pa-decision-inbox-decision-status-decision-rejected"),
    ).toHaveTextContent("已拒绝");
    expect(
      screen.getByTestId("pa-decision-inbox-decision-status-decision-consumed"),
    ).toHaveTextContent("已消耗");
    expect(screen.getByTestId("pa-decision-inbox-decision-decision-revoked")).toHaveTextContent(
      "本人撤回发布授权",
    );
    expect(
      screen.getByTestId("pa-decision-inbox-decision-approval-decision-active"),
    ).toHaveTextContent("已批准（approved）");
    expect(
      screen.getByTestId("pa-decision-inbox-decision-acceptance-decision-active"),
    ).toHaveTextContent("待验收（pending）");
    expect(
      screen.getByTestId("pa-decision-inbox-decision-decision-rejected"),
    ).toHaveTextContent("批准状态（独立）=已拒绝（rejected）");
    expect(
      screen.getByTestId("pa-decision-inbox-decision-decision-rejected"),
    ).toHaveTextContent("验收状态（独立）=待验收（pending）");

    expect(screen.getByTestId("pa-decision-inbox-match-req-reuse")).toHaveTextContent(
      "可沿用（reuse）",
    );
    expect(screen.getByTestId("pa-decision-inbox-match-req-scope")).toHaveTextContent(
      "范围扩大（scope_expanded）",
    );
    expect(screen.getByTestId("pa-decision-inbox-match-req-expired")).toHaveTextContent(
      "已过期（expired）",
    );
    expect(screen.getByTestId("pa-decision-inbox-match-req-consumed")).toHaveTextContent(
      "一次性许可已消耗（one_time_consumed）",
    );
    expect(screen.getByTestId("pa-decision-inbox-exception-0")).toHaveTextContent(
      "孤儿引用（orphan_reference）",
    );
  });

  it("expands the read-only decision basis on demand and reports missing basis as unknown", () => {
    render(<DecisionInboxView state={{ status: "ok", data: PA_DECISION_INBOX }} />);

    expect(
      screen.queryByTestId("pa-decision-inbox-basis-inbox-item-approve"),
    ).not.toBeInTheDocument();
    const toggle = screen.getByTestId("pa-decision-inbox-basis-toggle-inbox-item-approve");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    const basis = screen.getByTestId("pa-decision-inbox-basis-inbox-item-approve");
    expect(basis).toHaveTextContent("本人 2026-12-20 已明确要求发布前必须由本人确认。");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(toggle);
    expect(
      screen.queryByTestId("pa-decision-inbox-basis-inbox-item-approve"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("pa-decision-inbox-basis-toggle-inbox-item-blocker"));
    expect(screen.getByTestId("pa-decision-inbox-basis-inbox-item-blocker")).toHaveTextContent(
      "无决定依据（未知，不得视为已授权）",
    );
  });

  it("renders an explicit non-green empty state", () => {
    render(<DecisionInboxView state={{ status: "ok", data: EMPTY_INBOX }} />);

    expect(screen.getByTestId("pa-decision-inbox-empty")).toHaveTextContent(
      "空态不代表已批准任何决定",
    );
    expect(screen.getByTestId("pa-decision-inbox-count-items")).toHaveTextContent("0");
    expect(screen.getByTestId("pa-decision-inbox-origin")).toHaveTextContent("来源未知");
    expect(screen.queryByTestId("pa-decision-inbox-item-inbox-item-approve")).not.toBeInTheDocument();
    expect(screen.queryByTestId("pa-decision-inbox-invalid")).not.toBeInTheDocument();
  });

  it("fails closed without qualifying on malformed payloads, then recovers on retry", () => {
    const base = PA_DECISION_INBOX;
    const malformedPayloads: readonly unknown[] = [
      { schema: "pa-decision-inbox/v1" },
      { ...base, schema: "pa-decision-inbox/v2" },
      { ...base, origin: "unknown" },
      { ...base, counts: { ...base.counts, blocked: 0 } },
      { ...base, extra: true },
      {
        ...base,
        items: [
          { ...base.items[0]!, locator: "https://example.invalid/approve" },
          ...base.items.slice(1),
        ],
      },
      {
        ...base,
        items: [
          { ...base.items[0]!, locator: "javascript:alert(1)" },
          ...base.items.slice(1),
        ],
      },
      {
        ...base,
        items: [
          { ...base.items[0]!, bucket: "await_user_confirmation" },
          ...base.items.slice(1),
        ],
      },
      {
        ...base,
        items: [
          ...base.items.slice(0, 3),
          { ...base.items[3]!, state: "pending" },
          base.items[4]!,
        ],
      },
      {
        ...base,
        items: [
          { ...base.items[0]!, blocked: false },
          ...base.items.slice(1),
        ],
      },
      {
        ...base,
        items: [
          { ...base.items[0]!, decisionId: "decision-missing" },
          ...base.items.slice(1),
        ],
      },
      {
        ...base,
        items: [
          { ...base.items[0]!, decisionStatus: "unknown" },
          ...base.items.slice(1),
        ],
      },
      {
        ...base,
        items: [
          ...base.items.slice(0, 4),
          {
            ...base.items[4]!,
            decisionId: "decision-revoked",
            decisionStatus: "revoked",
            blocked: false,
          },
        ],
      },
      {
        ...base,
        items: [
          ...base.items.slice(0, 1),
          { ...base.items[1]!, id: "inbox-item-approve" },
          ...base.items.slice(2),
        ],
      },
      {
        ...base,
        decisions: [
          {
            ...base.decisions[0]!,
            revokedAt: "2026-12-20T02:00:00Z",
          },
          ...base.decisions.slice(1),
        ],
      },
      {
        ...base,
        decisions: [
          {
            ...base.decisions[0]!,
            approvalState: "pending",
            acceptanceState: "accepted",
          },
          ...base.decisions.slice(1),
        ],
      },
      {
        ...base,
        decisions: [
          base.decisions[0]!,
          { ...base.decisions[1]!, reason: null },
          ...base.decisions.slice(2),
        ],
      },
      {
        ...base,
        decisions: [
          base.decisions[0]!,
          base.decisions[1]!,
          base.decisions[2]!,
          { ...base.decisions[3]!, source: "user_explicit" },
          base.decisions[4]!,
        ],
      },
      {
        ...base,
        decisions: [
          { ...base.decisions[0]!, createdAt: "2026-02-30T00:00:00Z" },
          ...base.decisions.slice(1),
        ],
      },
      {
        ...base,
        decisions: [
          base.decisions[0]!,
          { ...base.decisions[1]!, sourceKey: "src-active" },
          ...base.decisions.slice(2),
        ],
      },
      {
        ...base,
        matches: [
          {
            ...base.matches[1]!,
            outcome: "reuse",
            reusable: true,
            action: "reuse",
          },
          ...base.matches.slice(1),
        ],
      },
      {
        ...base,
        matches: [
          {
            ...base.matches[0]!,
            request: {
              ...base.matches[0]!.request,
              scope: ["proj-a", "workspace-wide"],
            },
          },
          ...base.matches.slice(1),
        ],
      },
      {
        ...base,
        matches: [
          {
            ...base.matches[0]!,
            request: {
              ...base.matches[0]!.request,
              requestedAt: "2026-12-25T00:00:00Z",
            },
          },
          ...base.matches.slice(1),
        ],
      },
      {
        ...base,
        matches: [
          {
            ...base.matches[0]!,
            request: {
              ...base.matches[0]!.request,
              permissions: ["publish", "delete"],
            },
          },
          ...base.matches.slice(1),
        ],
      },
      {
        ...base,
        matches: [
          {
            ...base.matches[0]!,
            action: "ask_user",
          },
          ...base.matches.slice(1),
        ],
      },
      {
        ...base,
        exceptions: [{ kind: "other", identity: "x", message: "y" }],
      },
    ];

    const onRetry = vi.fn();
    for (const payload of malformedPayloads) {
      const { unmount } = render(
        <DecisionInboxView
          state={{ status: "ok", data: payload as PaDecisionInboxDto }}
          onRetry={onRetry}
        />,
      );
      expect(screen.getByTestId("pa-decision-inbox-invalid")).toHaveTextContent("fail-closed");
      expect(screen.queryByTestId("pa-decision-inbox-item-inbox-item-approve")).not.toBeInTheDocument();
      expect(screen.queryByTestId("pa-decision-inbox-decisions")).not.toBeInTheDocument();
      expect(screen.queryByTestId("pa-decision-inbox-counts")).not.toBeInTheDocument();
      unmount();
    }
    const { rerender } = render(
      <DecisionInboxView state={{ status: "ok", data: PA_DECISION_INBOX }} />,
    );
    expect(screen.getByTestId("pa-decision-inbox-item-inbox-item-approve")).toBeInTheDocument();
    rerender(
      <DecisionInboxView
        state={{ status: "ok", data: malformedPayloads[0] as PaDecisionInboxDto }}
        onRetry={onRetry}
      />,
    );
    screen.getByTestId("pa-decision-inbox-invalid-retry").click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("renders loading, offline and error states without fabricating verdicts", () => {
    const { rerender } = render(<DecisionInboxView state={{ status: "loading" }} />);
    expect(screen.getByTestId("pa-decision-inbox-state-loading")).toHaveTextContent("加载中");

    rerender(
      <DecisionInboxView
        state={{ status: "offline", presentation: presentIpcError(hostUnavailableView()) }}
      />,
    );
    expect(screen.getByTestId("pa-decision-inbox-state-offline")).toHaveTextContent(
      "RENDERER_HOST_UNAVAILABLE",
    );

    rerender(
      <DecisionInboxView
        state={{ status: "error", presentation: describeIpcError({ code: "PA_CLI_TIMEOUT" }) }}
        onRetry={() => undefined}
      />,
    );
    expect(screen.getByTestId("pa-decision-inbox-state-code")).toHaveTextContent("PA_CLI_TIMEOUT");
    expect(screen.getByTestId("pa-decision-inbox-state-retry")).toBeInTheDocument();
  });
});

describe("DecisionInboxSection wiring", () => {
  it("loads the read-only decision inbox through the registered command", async () => {
    enableTauriRuntime();
    installHost();
    render(
      <QueryClientProvider client={createDesktopQueryClient()}>
        <DecisionInboxSection />
      </QueryClientProvider>,
    );

    expect(
      await screen.findByTestId("pa-decision-inbox-item-inbox-item-approve"),
    ).toBeInTheDocument();
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("pa_decision_inbox"));
    const commands = invokeMock.mock.calls.map(([command]) => command);
    expect(
      commands.every(
        (command) => !(MUTATION_IPC_COMMANDS as readonly string[]).includes(command as string),
      ),
    ).toBe(true);
  });

  it("recovers from an invalid payload after a retry returns valid data", async () => {
    enableTauriRuntime();
    let calls = 0;
    installHost(() => {
      calls += 1;
      return calls === 1 ? { ...PA_DECISION_INBOX, counts: { ...PA_DECISION_INBOX.counts, items: 99 } } : PA_DECISION_INBOX;
    });
    render(
      <QueryClientProvider client={createDesktopQueryClient()}>
        <DecisionInboxSection />
      </QueryClientProvider>,
    );

    const invalid = await screen.findByTestId("pa-decision-inbox-invalid");
    expect(invalid).toHaveTextContent("fail-closed");
    expect(
      screen.queryByTestId("pa-decision-inbox-item-inbox-item-approve"),
    ).not.toBeInTheDocument();
    screen.getByTestId("pa-decision-inbox-invalid-retry").click();
    expect(
      await screen.findByTestId("pa-decision-inbox-item-inbox-item-approve"),
    ).toBeInTheDocument();
  });

  it("surfaces an IPC failure without fabricating inbox items", async () => {
    enableTauriRuntime();
    installHost(() => Promise.reject({ code: "PA_CLI_TIMEOUT" }));
    render(
      <QueryClientProvider client={createDesktopQueryClient()}>
        <DecisionInboxSection />
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("pa-decision-inbox-state-error")).toHaveTextContent(
      "PA_CLI_TIMEOUT",
    );
    expect(screen.queryByTestId("pa-decision-inbox-decisions")).not.toBeInTheDocument();
  });
});

describe("D1/D2 TS/Rust contract", () => {
  it("keeps pa_decision_inbox read-only and registered on both sides", () => {
    expect(IPC_COMMAND_NAMES).toContain("pa_decision_inbox");
    expect(MUTATION_IPC_COMMANDS).not.toContain("pa_decision_inbox");
    const lib = readFileSync(LIB_RS, "utf8");
    const paClient = readFileSync(PA_CLIENT_RS, "utf8");
    expect(lib).toContain("pa_decision_inbox");
    expect(paClient).toContain("\"decisionInbox\"");
    expect(paClient).toContain("\"pa-decision-inbox/v1\"");
    expect(paClient).toContain("fn validate_decision_inbox_response");
    expect(paClient).toContain("fn expected_decision_match_outcome");
    expect(NAV_SECTIONS.map((section) => section.id)).toContain("inbox");
  });

  it("renders locators and basis as plain text without HTML sinks", () => {
    const source = readFileSync(DECISION_INBOX_VIEW, "utf8");
    expect(source).not.toContain("dangerouslySetInnerHTML");
    expect(source).not.toContain("<a ");
    expect(source).not.toContain("href=");
    expect(source).not.toContain("window.open");
    expect(source).toContain("readDecisionInbox");
    expect(source).toContain("pa-decision-inbox-invalid");
  });

  it("uses the documented wire shape in the shared fixture", () => {
    const raw = PA_DECISION_INBOX;
    expect(Object.keys(raw).sort()).toEqual(
      ["counts", "decisions", "exceptions", "items", "matches", "origin", "schema", "scopeProjectId"].sort(),
    );
    expect(raw.schema).toBe("pa-decision-inbox/v1");
    expect(Object.keys(raw.items[0]!).sort()).toEqual(
      [
        "basis",
        "blocked",
        "blocking",
        "bucket",
        "changedAt",
        "conditions",
        "decisionId",
        "decisionStatus",
        "expiresAt",
        "id",
        "kind",
        "locator",
        "object",
        "owner",
        "priority",
        "projectId",
        "purpose",
        "reachability",
        "recordedAt",
        "scope",
        "source",
        "state",
        "synthetic",
        "title",
      ].sort(),
    );
    expect(Object.keys(raw.decisions[0]!).sort()).toEqual(
      [
        "acceptanceState",
        "approvalState",
        "blocked",
        "conditions",
        "consumedAt",
        "createdAt",
        "environment",
        "expiresAt",
        "id",
        "object",
        "oneTime",
        "permissions",
        "projectId",
        "purpose",
        "reason",
        "risk",
        "revokedAt",
        "scope",
        "source",
        "sourceKey",
        "status",
        "synthetic",
        "updatedAt",
      ].sort(),
    );
    expect(Object.keys(raw.matches[0]!).sort()).toEqual(
      ["action", "decisionId", "outcome", "reason", "reusable", "request", "requestId"].sort(),
    );
    expect(Object.keys(raw.matches[0]!.request).sort()).toEqual(
      [
        "conditionsSatisfied",
        "environment",
        "object",
        "permissions",
        "purpose",
        "requestedAt",
        "risk",
        "scope",
      ].sort(),
    );
    expect(Object.keys(raw.counts)).toHaveLength(23);
  });
});
