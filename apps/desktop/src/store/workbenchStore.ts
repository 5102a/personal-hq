import { create } from "zustand";
import type { ScopeSelector } from "./queryKeys";

/**
 * UI-local state (`ARCHITECTURE.md` §3.3: Zustand for selected tab, filters,
 * sidebar collapse). Server snapshots stay in the Query cache; this store never
 * holds credentials or server data.
 */
export type NavSectionId =
  | "overview"
  | "projects"
  | "sessions"
  | "traces"
  | "bots"
  | "pa"
  | "acceptance"
  | "inbox"
  | "briefing"
  | "doctor";

export interface WorkbenchState {
  readonly activeSection: NavSectionId;
  readonly selectedFactoryId: string | null;
  readonly selectedProjectId: string | null;
  readonly sidebarCollapsed: boolean;
  readonly inspectorOpen: boolean;
  readonly notificationsOpen: boolean;
  readonly setActiveSection: (id: NavSectionId) => void;
  readonly selectProject: (factoryId: string, projectId: string) => void;
  readonly clearProject: () => void;
  readonly toggleSidebar: () => void;
  readonly toggleInspector: () => void;
  readonly toggleNotifications: () => void;
  readonly closeNotifications: () => void;
}

type WorkbenchData = Omit<
  WorkbenchState,
  | "setActiveSection"
  | "selectProject"
  | "clearProject"
  | "toggleSidebar"
  | "toggleInspector"
  | "toggleNotifications"
  | "closeNotifications"
>;

export const INITIAL_WORKBENCH_STATE: WorkbenchData = {
  activeSection: "overview",
  selectedFactoryId: null,
  selectedProjectId: null,
  sidebarCollapsed: false,
  inspectorOpen: true,
  notificationsOpen: false,
};

export const useWorkbenchStore = create<WorkbenchState>()((set) => ({
  ...INITIAL_WORKBENCH_STATE,
  setActiveSection: (activeSection) => set({ activeSection }),
  selectProject: (selectedFactoryId, selectedProjectId) =>
    set({ selectedFactoryId, selectedProjectId }),
  clearProject: () => set({ selectedFactoryId: null, selectedProjectId: null }),
  toggleSidebar: () => set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed })),
  toggleInspector: () => set((state) => ({ inspectorOpen: !state.inspectorOpen })),
  toggleNotifications: () =>
    set((state) => ({ notificationsOpen: !state.notificationsOpen })),
  closeNotifications: () => set({ notificationsOpen: false }),
}));

/**
 * Selected project scope, or `null` while nothing (or something unusable) is
 * selected. Blank ids never produce a scope, so the cache-isolation helper can
 * never be handed an ambiguous selector.
 */
export function selectedScopeOf(
  state: Pick<WorkbenchState, "selectedFactoryId" | "selectedProjectId">,
): ScopeSelector | null {
  const factoryId = state.selectedFactoryId;
  const projectId = state.selectedProjectId;
  if (factoryId === null || projectId === null) {
    return null;
  }
  if (factoryId.trim().length === 0 || projectId.trim().length === 0) {
    return null;
  }
  return { factoryId, projectId };
}
