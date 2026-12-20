import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DesktopSkeletonStatus,
  PaGoalDiffDto,
  PaGoalDraftDto,
  PaGoalProposalConfirmDto,
  PaGoalProposalPreviewDto,
  PaGoalReviseConfirmDto,
} from "../src/ipc";
import { createDesktopQueryClient } from "../src/store/queryClient";
import type { ViewState } from "../src/views/data/state";
import { makeIdempotencyKey, PaGoalPanels } from "../src/views/PaGoalPanels";
import { HOST_STATUS, PA_GOAL_WORKSPACE } from "./fixtures/viewFixtures";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const DIGEST = "a".repeat(64);
const PREVIEW_DIGEST = "b".repeat(64);
const A1_TEXT = "再加一条限制：不要中断已经在制的任务";
const C1_TEXT = "本地影音优先，AD 串流等待新版 AD";

const DIFF: PaGoalDiffDto = {
  title: { before: "Goal One", after: "Goal One", changed: false },
  owner: { before: "owner-a", after: "owner-a", changed: false },
  acceptance: { before: "Acceptance One", after: "Acceptance One", changed: false },
  priority: { before: 1, after: 1, changed: false },
  constraints: {
    before: ["不得重发已受理任务"],
    after: ["不得重发已受理任务", "不中断在制的任务"],
    added: ["不中断在制的任务"],
    removed: [],
    changed: true,
  },
  priorityNote: { before: null, after: null, changed: false },
  changedFields: ["constraints"],
  unchangedFields: ["priorityNote", "title", "owner", "acceptance", "priority"],
  diffLines: ["constraints +1", "title unchanged", "owner unchanged", "acceptance unchanged"],
};

const DRAFT: PaGoalDraftDto = {
  kind: "draft",
  goalId: "goal-1",
  baseRevision: 1,
  proposedRevision: 2,
  noChange: false,
  draft: {
    id: "goal-1",
    title: "Goal One",
    owner: "owner-a",
    acceptance: "Acceptance One",
    priority: 1,
    constraints: ["不得重发已受理任务", "不中断在制的任务"],
    decider: "user",
    source: "natural_language_draft",
  },
  diff: DIFF,
  diffLines: DIFF.diffLines,
  confirmDigest: DIGEST,
};

const REVISED: PaGoalReviseConfirmDto = {
  kind: "revised",
  goalId: "goal-1",
  revision: 2,
  previousRevision: 1,
  adjustmentId: "adj-1",
  decider: "user",
  source: "natural_language_draft",
  recordedAt: "2026-01-01T00:00:01Z",
  diff: DIFF,
  diffLines: DIFF.diffLines,
  revisionData: {
    id: "goal-1",
    revision: 2,
    previousRevision: 1,
    title: "Goal One",
    owner: "owner-a",
    acceptance: "Acceptance One",
    priority: 1,
    constraints: ["不得重发已受理任务", "不中断在制的任务"],
    decider: "user",
    source: "natural_language_draft",
    recordedAt: "2026-01-01T00:00:01Z",
  },
  draft: DRAFT.draft,
  replayed: false,
};

const PRESERVED = {
  core: "产品核心：本地影音 + 后续 AD 串流",
  items: ["产品核心：本地影音 + 后续 AD 串流", "原验收项全部保留"],
  originalAcceptance: "Acceptance One",
  originalAcceptanceRef: "goal-1@1",
  acceptance: {
    original: "Acceptance One",
    proposed: "Acceptance One",
    originalRef: "goal-1@1",
    changed: false,
  },
};

const AFFECTED = [
  {
    objectId: "goal-1",
    objectType: "goal" as const,
    effect: "adjust" as const,
    impact: "继续推进：本地影音优先",
  },
];

const PREVIEW: PaGoalProposalPreviewDto = {
  kind: "preview",
  proposalId: "prop-1",
  goalId: "goal-1",
  baseRevision: 1,
  decider: "user",
  text: C1_TEXT,
  continue: ["pico-local-av"],
  pause: ["ad-stream-wait-new-sdk"],
  keepOriginalOrder: ["pico-local-av 原单保留，不重发"],
  resumeCondition: ["新版 AD SDK 就绪且兼容核验通过"],
  preserved: PRESERVED,
  affected: AFFECTED,
  unaffected: ["pico-local-av 在制/原单不受影响", "原验收项"],
  onBack: "原计划保持不变，无修改",
  acceptanceChange: null,
  proposed: {
    title: "Goal One",
    owner: "owner-a",
    acceptance: "Acceptance One",
    priority: 1,
    constraints: ["不得重发已受理任务", "AD 串流等待新版 SDK"],
  },
  noChange: false,
  confirmDigest: PREVIEW_DIGEST,
};

const RECORDED: PaGoalProposalConfirmDto = {
  kind: "recorded",
  adjustmentId: "adj-dir-1",
  proposalId: "prop-1",
  goalId: "goal-1",
  baseRevision: 1,
  resultRevision: 2,
  previousRevision: 1,
  decider: "user",
  decidedAt: "2026-01-01T00:00:02Z",
  recorded: ["具体影响", "决定人 user", "确认时间"],
  affected: AFFECTED,
  unaffected: ["pico-local-av 在制/原单不受影响", "原验收项"],
  continue: PREVIEW.continue,
  pause: PREVIEW.pause,
  keepOriginalOrder: PREVIEW.keepOriginalOrder,
  resumeCondition: PREVIEW.resumeCondition,
  preserved: PRESERVED,
  acceptanceChange: null,
  originalAcceptanceRef: "goal-1@1",
  onBack: PREVIEW.onBack,
  replayed: false,
  revision: {
    id: "goal-1",
    revision: 2,
    previousRevision: 1,
    title: "Goal One",
    owner: "owner-a",
    acceptance: "Acceptance One",
    priority: 1,
    constraints: ["不得重发已受理任务", "AD 串流等待新版 SDK"],
    decider: "user",
    source: "direction_adjustment",
    recordedAt: "2026-01-01T00:00:02Z",
  },
};

const HOST_OK: ViewState<DesktopSkeletonStatus> = { status: "ok", data: HOST_STATUS };

type Handler = (args: unknown) => unknown;

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ = {};
}

function installHost(handlers: Readonly<Record<string, Handler>>): void {
  invokeMock.mockImplementation((command: string, args?: unknown) => {
    const handler = handlers[command];
    if (handler === undefined) {
      return Promise.reject(new Error(`unexpected command: ${command}`));
    }
    try {
      return Promise.resolve(handler(args));
    } catch (error: unknown) {
      return Promise.reject(error);
    }
  });
}

function renderPanels(hostState: ViewState<DesktopSkeletonStatus> = HOST_OK) {
  const client = createDesktopQueryClient();
  return render(
    <QueryClientProvider client={client}>
      <PaGoalPanels hostState={hostState} enabled={hostState.status === "ok"} />
    </QueryClientProvider>,
  );
}

function callsOf(command: string): readonly unknown[][] {
  return invokeMock.mock.calls.filter(([name]) => name === command);
}

beforeEach(() => {
  invokeMock.mockReset();
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("A1 goal revision panel", () => {
  it("shows a read-only draft diff and cancel never confirms", async () => {
    enableTauriRuntime();
    let draftArgs: unknown;
    let workspaceCalls = 0;
    installHost({
      pa_goal_workspace: () => {
        workspaceCalls += 1;
        return PA_GOAL_WORKSPACE;
      },
      pa_goal_draft: (args) => {
        draftArgs = args;
        return DRAFT;
      },
      pa_goal_revise_confirm: () => {
        throw new Error("confirm must not be called");
      },
    });
    renderPanels();
    await screen.findByTestId("pa-a1-card");

    fireEvent.change(screen.getByTestId("pa-a1-text"), { target: { value: A1_TEXT } });
    fireEvent.click(screen.getByTestId("pa-a1-draft-button"));

    expect(await screen.findByTestId("pa-a1-draft")).toHaveTextContent("constraints +1");
    expect(screen.getByTestId("pa-a1-confirm-digest")).toHaveTextContent(DIGEST);
    expect(draftArgs).toEqual({ text: A1_TEXT, decider: "user", goalId: "goal-1" });
    expect(callsOf("pa_goal_revise_confirm")).toHaveLength(0);

    fireEvent.click(screen.getByTestId("pa-a1-cancel-button"));
    expect(screen.queryByTestId("pa-a1-draft")).not.toBeInTheDocument();
    expect(callsOf("pa_goal_revise_confirm")).toHaveLength(0);
    expect(workspaceCalls).toBe(1);
  });

  it("defaults the decider to user and allows an explicit edit", async () => {
    enableTauriRuntime();
    let draftArgs: unknown;
    installHost({
      pa_goal_workspace: () => PA_GOAL_WORKSPACE,
      pa_goal_draft: (args) => {
        draftArgs = args;
        return DRAFT;
      },
    });
    renderPanels();
    await screen.findByTestId("pa-a1-card");

    expect(screen.getByTestId("pa-a1-decider")).toHaveValue("user");
    fireEvent.change(screen.getByTestId("pa-a1-decider"), { target: { value: "operator-a" } });
    fireEvent.change(screen.getByTestId("pa-a1-text"), { target: { value: A1_TEXT } });
    fireEvent.click(screen.getByTestId("pa-a1-draft-button"));

    await screen.findByTestId("pa-a1-draft");
    expect(draftArgs).toEqual({ text: A1_TEXT, decider: "operator-a", goalId: "goal-1" });
  });

  it("uses a fresh idempotency key after remount for different noChange confirmations", async () => {
    enableTauriRuntime();
    const keys: string[] = [];
    const noChangeDraft: PaGoalDraftDto = {
      ...DRAFT,
      proposedRevision: 1,
      noChange: true,
    };
    installHost({
      pa_goal_workspace: () => PA_GOAL_WORKSPACE,
      pa_goal_draft: () => noChangeDraft,
      pa_goal_revise_confirm: (args) => {
        keys.push((args as { idempotencyKey: string }).idempotencyKey);
        return REVISED;
      },
    });
    const first = renderPanels();
    await screen.findByTestId("pa-a1-card");
    fireEvent.change(screen.getByTestId("pa-a1-text"), { target: { value: A1_TEXT } });
    fireEvent.click(screen.getByTestId("pa-a1-draft-button"));
    await screen.findByTestId("pa-a1-draft");
    fireEvent.click(screen.getByTestId("pa-a1-confirm-button"));
    await screen.findByTestId("pa-a1-confirm-result");
    first.unmount();

    renderPanels();
    await screen.findByTestId("pa-a1-card");
    fireEvent.change(screen.getByTestId("pa-a1-text"), { target: { value: `${A1_TEXT}（第二轮）` } });
    fireEvent.click(screen.getByTestId("pa-a1-draft-button"));
    await screen.findByTestId("pa-a1-draft");
    fireEvent.click(screen.getByTestId("pa-a1-confirm-button"));
    await waitFor(() => expect(keys).toHaveLength(2));

    expect(keys[0]).not.toBe(keys[1]);
    for (const key of keys) {
      expect(key).toMatch(
        /^a1-goal-1-1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
    }
  });

  it("confirms with the draft digest, stable idempotency key and records the decider", async () => {
    enableTauriRuntime();
    let confirmArgs: unknown;
    let workspaceCalls = 0;
    installHost({
      pa_goal_workspace: () => {
        workspaceCalls += 1;
        return PA_GOAL_WORKSPACE;
      },
      pa_goal_draft: () => DRAFT,
      pa_goal_revise_confirm: (args) => {
        confirmArgs = args;
        return REVISED;
      },
    });
    renderPanels();
    await screen.findByTestId("pa-a1-card");

    fireEvent.change(screen.getByTestId("pa-a1-text"), { target: { value: A1_TEXT } });
    fireEvent.click(screen.getByTestId("pa-a1-draft-button"));
    await screen.findByTestId("pa-a1-draft");
    fireEvent.click(screen.getByTestId("pa-a1-confirm-button"));

    const result = await screen.findByTestId("pa-a1-confirm-result");
    expect(result).toHaveTextContent("r2");
    expect(result).toHaveTextContent("adj-1");
    expect(result).toHaveTextContent("user");
    expect(result).toHaveTextContent("2026-01-01T00:00:01Z");
    expect(confirmArgs).toMatchObject({
      goalId: "goal-1",
      text: A1_TEXT,
      decider: "user",
      confirmDigest: DIGEST,
    });
    expect((confirmArgs as { idempotencyKey: string }).idempotencyKey).toMatch(
      /^a1-goal-1-1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    await waitFor(() => expect(workspaceCalls).toBeGreaterThanOrEqual(2));
    expect(screen.queryByTestId("pa-a1-draft")).not.toBeInTheDocument();
  });

  it("shows one clarification question and never writes", async () => {
    enableTauriRuntime();
    installHost({
      pa_goal_workspace: () => PA_GOAL_WORKSPACE,
      pa_goal_draft: () => ({
        kind: "clarify",
        goalId: "goal-1",
        question: "请说明要补充或调整的限制？",
        missing: "change",
      }),
      pa_goal_revise_confirm: () => {
        throw new Error("confirm must not be called");
      },
    });
    renderPanels();
    await screen.findByTestId("pa-a1-card");

    fireEvent.change(screen.getByTestId("pa-a1-text"), { target: { value: "调整一下" } });
    fireEvent.click(screen.getByTestId("pa-a1-draft-button"));

    const clarify = await screen.findByTestId("pa-a1-clarify");
    expect(clarify).toHaveTextContent("请说明要补充或调整的限制？");
    expect(clarify).toHaveTextContent("未写入任何修订");
    expect(screen.getByTestId("pa-a1-confirm-button")).toBeDisabled();
    expect(callsOf("pa_goal_revise_confirm")).toHaveLength(0);

    fireEvent.click(screen.getByTestId("pa-a1-cancel-button"));
    expect(screen.queryByTestId("pa-a1-clarify")).not.toBeInTheDocument();
  });

  it("shows the append-only revision history from the workspace", async () => {
    enableTauriRuntime();
    installHost({ pa_goal_workspace: () => PA_GOAL_WORKSPACE });
    renderPanels();

    expect(await screen.findByTestId("pa-goal-history")).toHaveTextContent("append-only");
    expect(screen.getByTestId("pa-goal-revision-1")).toHaveTextContent("Goal One");
    expect(screen.getByTestId("pa-goal-revision-1")).toHaveTextContent("owner-a");
    expect(screen.getByTestId("pa-goal-adjustments-empty")).toHaveTextContent("暂无已记录调整");
  });
});

describe("C1 direction adjustment panel", () => {
  it("previews read-only and back leaves the plan unchanged without writes", async () => {
    enableTauriRuntime();
    let previewArgs: unknown;
    installHost({
      pa_goal_workspace: () => PA_GOAL_WORKSPACE,
      pa_goal_proposal_preview: (args) => {
        previewArgs = args;
        return PREVIEW;
      },
      pa_goal_proposal_confirm: () => {
        throw new Error("confirm must not be called");
      },
    });
    renderPanels();
    await screen.findByTestId("pa-c1-card");

    fireEvent.change(screen.getByTestId("pa-c1-text"), { target: { value: C1_TEXT } });
    fireEvent.click(screen.getByTestId("pa-c1-preview-button"));

    const preview = await screen.findByTestId("pa-c1-preview");
    expect(preview).toHaveTextContent("pico-local-av");
    expect(preview).toHaveTextContent("ad-stream-wait-new-sdk");
    expect(preview).toHaveTextContent("原验收");
    expect(preview).toHaveTextContent("原计划保持不变，无修改");
    expect(screen.getByTestId("pa-c1-continue")).toHaveTextContent("pico-local-av");
    expect(screen.getByTestId("pa-c1-pause")).toHaveTextContent("ad-stream-wait-new-sdk");
    expect(screen.getByTestId("pa-c1-resume")).toHaveTextContent("新版 AD SDK 就绪且兼容核验通过");
    expect(screen.getByTestId("pa-c1-unaffected")).toHaveTextContent("原验收项");
    expect(previewArgs).toEqual({
      goalId: "goal-1",
      text: C1_TEXT,
      decider: "user",
      proposalId: null,
      acceptanceChange: null,
    });
    expect(callsOf("pa_goal_proposal_confirm")).toHaveLength(0);

    fireEvent.click(screen.getByTestId("pa-c1-back-button"));
    expect(screen.queryByTestId("pa-c1-preview")).not.toBeInTheDocument();
    expect(screen.getByTestId("pa-c1-back-note")).toHaveTextContent("原计划保持不变，无修改");
    expect(callsOf("pa_goal_proposal_confirm")).toHaveLength(0);
  });

  it("confirms with the preview digest and records impact, decider and time", async () => {
    enableTauriRuntime();
    let confirmArgs: unknown;
    let workspaceCalls = 0;
    installHost({
      pa_goal_workspace: () => {
        workspaceCalls += 1;
        return PA_GOAL_WORKSPACE;
      },
      pa_goal_proposal_preview: () => PREVIEW,
      pa_goal_proposal_confirm: (args) => {
        confirmArgs = args;
        return RECORDED;
      },
    });
    renderPanels();
    await screen.findByTestId("pa-c1-card");

    fireEvent.change(screen.getByTestId("pa-c1-text"), { target: { value: C1_TEXT } });
    fireEvent.click(screen.getByTestId("pa-c1-preview-button"));
    await screen.findByTestId("pa-c1-preview");
    fireEvent.click(screen.getByTestId("pa-c1-confirm-button"));

    const result = await screen.findByTestId("pa-c1-confirm-result");
    expect(result).toHaveTextContent("r1 → r2");
    expect(result).toHaveTextContent("adj-dir-1");
    expect(result).toHaveTextContent("user");
    expect(result).toHaveTextContent("2026-01-01T00:00:02Z");
    expect(screen.getByTestId("pa-c1-recorded")).toHaveTextContent("具体影响");
    expect(confirmArgs).toMatchObject({
      goalId: "goal-1",
      text: C1_TEXT,
      decider: "user",
      confirmDigest: PREVIEW_DIGEST,
      proposalId: "prop-1",
      acceptanceChange: null,
    });
    expect((confirmArgs as { idempotencyKey: string }).idempotencyKey).toMatch(
      /^c1-goal-1-1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    await waitFor(() => expect(workspaceCalls).toBeGreaterThanOrEqual(2));
    expect(screen.queryByTestId("pa-c1-preview")).not.toBeInTheDocument();
  });

  it("sends an explicit acceptance change and keeps the original reference", async () => {
    enableTauriRuntime();
    let previewArgs: unknown;
    const previewWithAcceptance: PaGoalProposalPreviewDto = {
      ...PREVIEW,
      acceptanceChange: {
        original: "Acceptance One",
        proposed: "Acceptance Two",
        originalRef: "goal-1@1",
        changed: true,
      },
      preserved: {
        ...PRESERVED,
        acceptance: {
          original: "Acceptance One",
          proposed: "Acceptance Two",
          originalRef: "goal-1@1",
          changed: true,
        },
      },
    };
    installHost({
      pa_goal_workspace: () => PA_GOAL_WORKSPACE,
      pa_goal_proposal_preview: (args) => {
        previewArgs = args;
        return previewWithAcceptance;
      },
      pa_goal_proposal_confirm: () => ({
        ...RECORDED,
        acceptanceChange: previewWithAcceptance.acceptanceChange,
        preserved: previewWithAcceptance.preserved,
      }),
    });
    renderPanels();
    await screen.findByTestId("pa-c1-card");

    fireEvent.change(screen.getByTestId("pa-c1-text"), { target: { value: C1_TEXT } });
    fireEvent.change(screen.getByTestId("pa-c1-acceptance-input"), {
      target: { value: "Acceptance Two" },
    });
    fireEvent.click(screen.getByTestId("pa-c1-preview-button"));

    expect(await screen.findByTestId("pa-c1-acceptance-change")).toHaveTextContent(
      "Acceptance One → Acceptance Two",
    );
    expect(previewArgs).toMatchObject({ acceptanceChange: "Acceptance Two" });
    expect(callsOf("pa_goal_proposal_confirm")).toHaveLength(0);
  });

  it("shows a single clarification question and keeps confirm disabled", async () => {
    enableTauriRuntime();
    installHost({
      pa_goal_workspace: () => PA_GOAL_WORKSPACE,
      pa_goal_proposal_preview: () => ({
        kind: "clarify",
        goalId: "goal-1",
        question: "未找到要调整的任务，请说明具体任务？",
        missing: "continueTarget",
      }),
      pa_goal_proposal_confirm: () => {
        throw new Error("confirm must not be called");
      },
    });
    renderPanels();
    await screen.findByTestId("pa-c1-card");

    fireEvent.change(screen.getByTestId("pa-c1-text"), { target: { value: "调整一下" } });
    fireEvent.click(screen.getByTestId("pa-c1-preview-button"));

    const clarify = await screen.findByTestId("pa-c1-clarify");
    expect(clarify).toHaveTextContent("未找到要调整的任务，请说明具体任务？");
    expect(clarify).toHaveTextContent("missing=continueTarget");
    expect(clarify).toHaveTextContent("未写入任何调整");
    expect(screen.getByTestId("pa-c1-confirm-button")).toBeDisabled();
    expect(callsOf("pa_goal_proposal_confirm")).toHaveLength(0);
  });

  it("shows a host rejection honestly and does not claim success", async () => {
    enableTauriRuntime();
    installHost({
      pa_goal_workspace: () => PA_GOAL_WORKSPACE,
      pa_goal_proposal_preview: () => PREVIEW,
      pa_goal_proposal_confirm: () => {
        throw { code: "PA_CLI_REJECTED", cliCode: "proposal_mismatch" };
      },
    });
    renderPanels();
    await screen.findByTestId("pa-c1-card");

    fireEvent.change(screen.getByTestId("pa-c1-text"), { target: { value: C1_TEXT } });
    fireEvent.click(screen.getByTestId("pa-c1-preview-button"));
    await screen.findByTestId("pa-c1-preview");
    fireEvent.click(screen.getByTestId("pa-c1-confirm-button"));

    const error = await screen.findByTestId("pa-c1-error");
    expect(error).toHaveTextContent("PA_CLI_REJECTED");
    expect(error).toHaveTextContent("PA 请求被拒绝");
    expect(screen.queryByTestId("pa-c1-confirm-result")).not.toBeInTheDocument();
    expect(screen.getByTestId("pa-c1-preview")).toBeInTheDocument();
  });
});

describe("PaGoalPanels workspace states", () => {
  it("shows an honest empty state without forms", async () => {
    enableTauriRuntime();
    installHost({ pa_goal_workspace: () => ({ goals: [] }) });
    renderPanels();

    expect(await screen.findByTestId("pa-goal-workspace-empty")).toHaveTextContent("暂无 PA 目标");
    expect(screen.queryByTestId("pa-a1-card")).not.toBeInTheDocument();
    expect(screen.queryByTestId("pa-c1-card")).not.toBeInTheDocument();
  });

  it("stays offline without invoking IPC when the host is offline", async () => {
    const offline: ViewState<DesktopSkeletonStatus> = {
      status: "offline",
      presentation: {
        code: "RENDERER_HOST_UNAVAILABLE",
        kind: "offline",
        source: "renderer",
        title: "宿主不可用",
        detail: "无 Tauri 运行时",
        allowsManualRetry: false,
        known: true,
      },
    };
    renderPanels(offline);

    expect(await screen.findByTestId("pa-goal-workspace-state-offline")).toHaveTextContent(
      "RENDERER_HOST_UNAVAILABLE",
    );
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe("makeIdempotencyKey", () => {
  const UUID = "11111111-1111-4111-8111-111111111111";
  const KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;

  it("keeps the exact short key shape", () => {
    expect(makeIdempotencyKey("a1", "goal-1", 1, UUID)).toBe(`a1-goal-1-1-${UUID}`);
    expect(makeIdempotencyKey("c1", "goal-1", 12, UUID)).toBe(`c1-goal-1-12-${UUID}`);
  });

  it("stays within 128 characters for long goal ids while remaining unique", () => {
    const longA = "g".repeat(128);
    const longB = `g${"h".repeat(199)}`;
    const keyA = makeIdempotencyKey("a1", longA, 1, UUID);
    const keyB = makeIdempotencyKey("a1", longB, 1, UUID);
    expect(keyA.length).toBeLessThanOrEqual(128);
    expect(keyB.length).toBeLessThanOrEqual(128);
    expect(keyA).toMatch(KEY_PATTERN);
    expect(keyB).toMatch(KEY_PATTERN);
    expect(keyA.startsWith("a1-")).toBe(true);
    expect(keyA.endsWith(`-1-${UUID}`)).toBe(true);
    expect(keyA).not.toBe(keyB);
    expect(keyA).toBe(makeIdempotencyKey("a1", longA, 1, UUID));

    const c1Long = makeIdempotencyKey("c1", "k".repeat(200), 34, UUID);
    expect(c1Long.length).toBeLessThanOrEqual(128);
    expect(c1Long).toMatch(KEY_PATTERN);
    expect(c1Long.startsWith("c1-")).toBe(true);
    expect(c1Long.endsWith(`-34-${UUID}`)).toBe(true);
  });

  it("leaves the goal id verbatim up to the boundary and truncates with a hash past it", () => {
    const suffix = `-1-${UUID}`;
    const maxGoalPart = 128 - 2 - 1 - suffix.length;
    const exact = "x".repeat(maxGoalPart);
    expect(makeIdempotencyKey("a1", exact, 1, UUID)).toBe(`a1-${exact}${suffix}`);
    const over = `${"x".repeat(maxGoalPart)}y`;
    const truncated = makeIdempotencyKey("a1", over, 1, UUID);
    expect(truncated.length).toBeLessThanOrEqual(128);
    expect(truncated).toMatch(KEY_PATTERN);
    expect(truncated).not.toBe(`a1-${over}${suffix}`);
  });
});
