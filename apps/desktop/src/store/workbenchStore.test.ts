import { beforeEach, describe, expect, it } from "vitest";
import { INITIAL_WORKBENCH_STATE, selectedScopeOf, useWorkbenchStore } from "./workbenchStore";

beforeEach(() => {
  useWorkbenchStore.setState({ ...INITIAL_WORKBENCH_STATE });
});

describe("workbench store", () => {
  it("starts on the overview with no project selected and both columns open", () => {
    const state = useWorkbenchStore.getState();
    expect(state.activeSection).toBe("overview");
    expect(state.selectedFactoryId).toBeNull();
    expect(state.selectedProjectId).toBeNull();
    expect(state.sidebarCollapsed).toBe(false);
    expect(state.inspectorOpen).toBe(true);
    expect(state.notificationsOpen).toBe(false);
  });

  it("opens, toggles and closes the renderer notification drawer", () => {
    useWorkbenchStore.getState().toggleNotifications();
    expect(useWorkbenchStore.getState().notificationsOpen).toBe(true);
    useWorkbenchStore.getState().toggleNotifications();
    expect(useWorkbenchStore.getState().notificationsOpen).toBe(false);
    useWorkbenchStore.getState().toggleNotifications();
    useWorkbenchStore.getState().closeNotifications();
    expect(useWorkbenchStore.getState().notificationsOpen).toBe(false);
  });

  it("switches the active section", () => {
    useWorkbenchStore.getState().setActiveSection("traces");
    expect(useWorkbenchStore.getState().activeSection).toBe("traces");
  });

  it("selects and clears a project scope", () => {
    useWorkbenchStore.getState().selectProject("factory-a", "proj-a");
    expect(selectedScopeOf(useWorkbenchStore.getState())).toEqual({
      factoryId: "factory-a",
      projectId: "proj-a",
    });

    useWorkbenchStore.getState().clearProject();
    expect(selectedScopeOf(useWorkbenchStore.getState())).toBeNull();
  });

  it("toggles the sidebar and the inspector independently", () => {
    useWorkbenchStore.getState().toggleSidebar();
    expect(useWorkbenchStore.getState().sidebarCollapsed).toBe(true);
    expect(useWorkbenchStore.getState().inspectorOpen).toBe(true);

    useWorkbenchStore.getState().toggleInspector();
    expect(useWorkbenchStore.getState().sidebarCollapsed).toBe(true);
    expect(useWorkbenchStore.getState().inspectorOpen).toBe(false);
  });
});

describe("selectedScopeOf", () => {
  it("returns null when nothing is selected", () => {
    expect(selectedScopeOf({ selectedFactoryId: null, selectedProjectId: null })).toBeNull();
  });

  it("returns null for a half-selected or blank selection", () => {
    expect(selectedScopeOf({ selectedFactoryId: "factory-a", selectedProjectId: null })).toBeNull();
    expect(selectedScopeOf({ selectedFactoryId: null, selectedProjectId: "proj-a" })).toBeNull();
    expect(selectedScopeOf({ selectedFactoryId: " ", selectedProjectId: "proj-a" })).toBeNull();
    expect(selectedScopeOf({ selectedFactoryId: "factory-a", selectedProjectId: " " })).toBeNull();
  });
});
