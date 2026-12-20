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
  PA_BRIEF,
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
  pa_get_projects: PA_PROJECTS,
  ad_probe_hub: AD_HUB,
  desktop_get_db_status: DB_STATUS,
};

function enableTauriRuntime(): void {
  (window as unknown as { __TAURI_INTERNALS__?: Record<string, never> }).__TAURI_INTERNALS__ = {};
}

function installHost(): void {
  invokeMock.mockImplementation((command: string) => {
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
