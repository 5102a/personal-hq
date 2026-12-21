import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeIpcError, hostUnavailableView, presentIpcError } from "../src/ipc";
import {
  belongsToScope,
  isScopedKey,
  type ScopeSelector,
} from "../src/store/queryKeys";
import { createDesktopQueryClient } from "../src/store/queryClient";
import { INITIAL_WORKBENCH_STATE, useWorkbenchStore } from "../src/store/workbenchStore";
import { ProjectsView } from "../src/views/ProjectsView";
import { ViewSourcesProvider } from "../src/views/data/ViewSourcesProvider";
import type { ViewSources } from "../src/views/data/sources";
import ShellWorkbench from "../src/layout/ShellWorkbench";
import {
  AD_HUB,
  createFixtureViewSources,
  DB_STATUS,
  HOST_STATUS,
  PA_ADJUSTMENT_EXECUTION,
  PA_DECISION_INBOX,
  PA_ACCEPTANCE_REWORK,
  PA_DELIVERY_ACCEPTANCE,
  PA_BRIEF,
  PA_OPERATING_VIEW,
  PA_OUTCOME_PROGRESS,
  PA_PROJECTS,
} from "./fixtures/viewFixtures";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const ROUTES: Readonly<Record<string, unknown>> = {
  desktop_get_status: HOST_STATUS,
  desktop_window_hide: undefined,
  desktop_app_quit: undefined,
  pa_get_brief: PA_BRIEF,
  pa_get_history: { entries: [], pageLimitReached: false, nextAfter: null },
  pa_get_operating_view: PA_OPERATING_VIEW,
  pa_adjustment_execution: PA_ADJUSTMENT_EXECUTION,
  pa_delivery_acceptance: PA_DELIVERY_ACCEPTANCE,
  pa_outcome_progress: PA_OUTCOME_PROGRESS,
  pa_acceptance_rework: PA_ACCEPTANCE_REWORK,
  pa_decision_inbox: PA_DECISION_INBOX,
  pa_get_projects: PA_PROJECTS,
  ad_probe_hub: AD_HUB,
  desktop_get_db_status: DB_STATUS,
};

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ = {};
}

function installHost(overrides: Readonly<Record<string, () => unknown>> = {}): void {
  invokeMock.mockImplementation((command: string) => {
    const override = overrides[command];
    if (override !== undefined) {
      return Promise.resolve(override());
    }
    const value = ROUTES[command];
    return value === undefined && command !== "desktop_window_hide" && command !== "desktop_app_quit"
      ? Promise.reject(new Error(`unexpected command: ${command}`))
      : Promise.resolve(value);
  });
}

function renderWorkbench(sources?: ViewSources) {
  const client = createDesktopQueryClient();
  const tree = <ShellWorkbench />;
  const result = render(
    <QueryClientProvider client={client}>
      {sources === undefined ? tree : <ViewSourcesProvider sources={sources}>{tree}</ViewSourcesProvider>}
    </QueryClientProvider>,
  );
  return { client, ...result };
}

beforeEach(() => {
  invokeMock.mockReset();
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
});

afterEach(() => {
  Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
});

describe("ProjectsView", () => {
  it("lists projects with unknown defaults and selects a project", () => {
    const onSelectProject = vi.fn();
    render(
      <ProjectsView
        projectsState={{ status: "ok", data: PA_PROJECTS }}
        selectedScope={null}
        onSelectProject={onSelectProject}
        pipelinesState={{ status: "idle", reason: "未选择项目（全局作用域）：请选择项目以查看流水线。" }}
      />,
    );

    expect(screen.getByTestId("project-meta-factory-a-proj-a")).toHaveTextContent("riskLevel=low");
    expect(screen.getByTestId("project-meta-factory-a-proj-a")).toHaveTextContent("baseSha=abc123");
    expect(screen.getByTestId("project-meta-factory-a-proj-b")).toHaveTextContent("riskLevel=unknown");
    expect(screen.getByTestId("project-meta-factory-a-proj-b")).toHaveTextContent("baseSha=unknown");
    expect(screen.getByTestId("project-meta-factory-a-proj-b")).toHaveTextContent("checks=无");
    expect(screen.getByTestId("pipelines-state-idle")).toHaveTextContent("未选择项目");

    fireEvent.click(screen.getByTestId("project-option-factory-a-proj-b"));
    expect(onSelectProject).toHaveBeenCalledWith("factory-a", "proj-b");
  });

  it("renders pipeline rows with unknown defaults and empty/loading/offline/error states", () => {
    const { rerender } = render(
      <ProjectsView
        projectsState={{ status: "ok", data: { projects: [] } }}
        selectedScope={{ factoryId: "factory-a", projectId: "proj-a" }}
        onSelectProject={() => undefined}
        pipelinesState={{
          status: "ok",
          data: [
            { id: "pipe-1", name: "Build", stage: null, status: "queued", updatedAt: null },
          ],
        }}
      />,
    );
    expect(screen.getByTestId("projects-empty")).toHaveTextContent("项目目录为空");
    expect(screen.getByTestId("pipeline-row-pipe-1")).toHaveTextContent("unknown");
    expect(screen.getByTestId("pipeline-row-pipe-1")).toHaveTextContent("queued");

    rerender(
      <ProjectsView
        projectsState={{ status: "loading" }}
        selectedScope={null}
        onSelectProject={() => undefined}
        pipelinesState={{ status: "empty", message: "该项目暂无流水线记录。" }}
      />,
    );
    expect(screen.getByTestId("projects-state-loading")).toHaveTextContent("加载中");
    expect(screen.getByTestId("pipelines-state-empty")).toHaveTextContent("暂无流水线记录");

    rerender(
      <ProjectsView
        projectsState={{ status: "offline", presentation: presentIpcError(hostUnavailableView()) }}
        selectedScope={null}
        onSelectProject={() => undefined}
        pipelinesState={{ status: "offline", presentation: presentIpcError(hostUnavailableView()) }}
      />,
    );
    expect(screen.getByTestId("projects-state-offline")).toHaveTextContent(
      "RENDERER_HOST_UNAVAILABLE",
    );

    const onRetryProjects = vi.fn();
    rerender(
      <ProjectsView
        projectsState={{ status: "error", presentation: describeIpcError({ code: "PA_NODE_NOT_FOUND" }) }}
        selectedScope={null}
        onSelectProject={() => undefined}
        pipelinesState={{ status: "unavailable", reason: "SF 流水线只读代理尚未注册，unavailable" }}
        onRetryProjects={onRetryProjects}
      />,
    );
    expect(screen.getByTestId("projects-state-code")).toHaveTextContent("PA_NODE_NOT_FOUND");
    expect(screen.getByTestId("pipelines-state-unavailable")).toHaveTextContent(
      "SF 流水线只读代理尚未注册",
    );
  });
});

describe("ProjectsSection cross-project isolation", () => {
  it("clears scoped pipeline snapshots when switching or clearing the project", async () => {
    enableTauriRuntime();
    installHost();
    const list = vi.fn(async ({ scope }: { readonly scope: ScopeSelector }) => [
      {
        id: `pipe-${scope.projectId}`,
        name: `Pipeline ${scope.projectId}`,
        stage: "build",
        status: "queued",
        updatedAt: null,
      },
    ]);
    const sources = createFixtureViewSources({
      pipelines: { available: true, unavailableReason: "", list },
    });
    const { client } = renderWorkbench(sources);

    fireEvent.click(screen.getByRole("button", { name: /项目与流水线/ }));
    await screen.findByTestId("projects-list");
    expect(screen.getByTestId("pipelines-state-idle")).toHaveTextContent("未选择项目");

    fireEvent.click(screen.getByTestId("project-option-factory-a-proj-a"));
    expect(await screen.findByTestId("pipeline-row-pipe-proj-a")).toHaveTextContent(
      "Pipeline proj-a",
    );
    expect(screen.getByTestId("pipelines-scope")).toHaveTextContent("factory-a/proj-a");

    fireEvent.click(screen.getByTestId("project-option-factory-a-proj-b"));
    expect(await screen.findByTestId("pipeline-row-pipe-proj-b")).toHaveTextContent(
      "Pipeline proj-b",
    );
    expect(screen.queryByTestId("pipeline-row-pipe-proj-a")).not.toBeInTheDocument();
    expect(list).toHaveBeenNthCalledWith(1, {
      scope: { factoryId: "factory-a", projectId: "proj-a" },
    });
    expect(list).toHaveBeenNthCalledWith(2, {
      scope: { factoryId: "factory-a", projectId: "proj-b" },
    });

    await waitFor(() => {
      const scoped = client
        .getQueryCache()
        .findAll({ predicate: (query) => isScopedKey(query.queryKey) });
      expect(scoped.length).toBeGreaterThan(0);
      expect(
        scoped.every((query) =>
          belongsToScope(query.queryKey, { factoryId: "factory-a", projectId: "proj-b" }),
        ),
      ).toBe(true);
      expect(
        scoped.some((query) =>
          belongsToScope(query.queryKey, { factoryId: "factory-a", projectId: "proj-a" }),
        ),
      ).toBe(false);
    });

    fireEvent.click(screen.getByTestId("scope-clear"));
    await waitFor(() =>
      expect(screen.getByTestId("pipelines-state-idle")).toHaveTextContent("未选择项目"),
    );
    expect(
      client
        .getQueryCache()
        .findAll({ predicate: (query) => isScopedKey(query.queryKey) }),
    ).toHaveLength(0);
  });

  it("shows an honest unavailable state for production default pipeline sources", async () => {
    enableTauriRuntime();
    installHost();
    renderWorkbench();

    fireEvent.click(screen.getByRole("button", { name: /项目与流水线/ }));
    await screen.findByTestId("projects-list");
    fireEvent.click(screen.getByTestId("project-option-factory-a-proj-a"));

    await waitFor(() =>
      expect(screen.getByTestId("pipelines-state-unavailable")).toHaveTextContent(
        "SF 流水线只读代理尚未注册",
      ),
    );
    expect(screen.queryByTestId("pipelines-table")).not.toBeInTheDocument();
  });
});

describe("ProjectsSection KR1.5 goal tree (B2)", () => {
  it("renders goal→project→KR→acceptance→task→artifact, unassigned tasks and exception list", async () => {
    enableTauriRuntime();
    installHost();
    renderWorkbench();

    fireEvent.click(screen.getByRole("button", { name: /项目与流水线/ }));
    const card = await screen.findByTestId("projects-operating-tree");
    await waitFor(() =>
      expect(screen.getByTestId("operating-goal-goal-1")).toHaveTextContent(
        "Spatial Workbench 支持跨设备观看",
      ),
    );

    expect(card).toHaveTextContent("数据来源：合成夹具（synthetic）");
    expect(card).toHaveTextContent("待归属 1");
    expect(card).toHaveTextContent("重复引用 1");
    expect(screen.getByTestId("operating-project-spatial-workbench-synthetic")).toHaveTextContent(
      "Spatial Workbench 项目",
    );
    expect(screen.getByTestId("operating-key-result-kr-local-av")).toHaveTextContent(
      "PICO 本地影音可用",
    );
    expect(
      screen.getByTestId("operating-acceptance-spatial-workbench-synthetic:kr-local-av:acceptance"),
    ).toHaveTextContent("PICO 本地影音可在真机播放");
    expect(
      screen.getByTestId(
        "operating-task-project:spatial-workbench-synthetic:task:pico-local-av",
      ),
    ).toHaveTextContent("PICO 本地影音播放");
    expect(
      screen.getByTestId("operating-artifact-artifact:candidate-pico-local-av-v1"),
    ).toHaveTextContent("apk-synthetic");
    expect(
      screen.getByTestId("operating-key-result-kr-ad-stream"),
    ).toHaveTextContent("AD 串流在新版 SDK 下接入");

    expect(screen.getByTestId("operating-unassigned-unassigned-hotfix-synthetic")).toHaveTextContent(
      "无归属临时修复",
    );
    expect(screen.getByTestId("operating-unassigned-unassigned-hotfix-synthetic")).toHaveTextContent(
      "reason=unassigned_goal",
    );
    const duplicate = screen.getByTestId(
      "operating-exception-duplicate_reference-duplicate-reference:spatial-workbench-synthetic:pico-local-av:candidate-pico-local-av-v1",
    );
    expect(duplicate).toHaveTextContent("只计一次唯一关联");
    expect(duplicate).toHaveTextContent("出现次数=2");
    expect(screen.getByTestId("operating-associations")).toHaveTextContent("唯一关联 1 条");
    expect(screen.getByTestId("operating-associations")).toHaveTextContent("重复引用 1 次");
    expect(
      screen.getByTestId(
        "operating-exception-unassigned_task-unassigned-task:unassigned-hotfix-synthetic",
      ),
    ).toHaveTextContent("没有归属目标");
  });

  it("keeps same-title tasks in different projects distinct and lists the cross-project exception", async () => {
    enableTauriRuntime();
    installHost();
    renderWorkbench();

    fireEvent.click(screen.getByRole("button", { name: /项目与流水线/ }));
    await screen.findByTestId("operating-goal-goal-1");
    const spatialTask = screen.getByTestId(
      "operating-task-project:spatial-workbench-synthetic:task:task-av",
    );
    const otherTask = screen.getByTestId(
      "operating-task-project:other-project-synthetic:task:task-av-other",
    );
    expect(spatialTask).toHaveTextContent("本地影音播放");
    expect(otherTask).toHaveTextContent("本地影音播放");
    expect(spatialTask).toHaveTextContent("worker-a-synthetic");
    expect(otherTask).toHaveTextContent("worker-b-synthetic");
    const exception = screen.getByTestId(
      "operating-exception-cross_project_same_title-cross-project-same-title:本地影音播放",
    );
    expect(exception).toHaveTextContent("不合并");
    expect(exception).toHaveTextContent(
      "project:spatial-workbench-synthetic:task:task-av",
    );
    expect(exception).toHaveTextContent(
      "project:other-project-synthetic:task:task-av-other",
    );
  });

  it("shows a fail-closed error state instead of an empty or fabricated tree", async () => {
    enableTauriRuntime();
    installHost({
      pa_get_operating_view: () => Promise.reject({ code: "PA_NODE_NOT_FOUND" }),
    });
    renderWorkbench();

    fireEvent.click(screen.getByRole("button", { name: /项目与流水线/ }));
    const error = await screen.findByTestId("operating-tree-state-error");
    expect(error).toHaveTextContent("PA_NODE_NOT_FOUND");
    expect(screen.queryByTestId("operating-tree-goals")).not.toBeInTheDocument();
    expect(screen.queryByTestId("operating-unassigned-empty")).not.toBeInTheDocument();
  });
});
