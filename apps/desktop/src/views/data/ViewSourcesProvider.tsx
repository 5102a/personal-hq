import type { ReactNode } from "react";
import type { ViewSources } from "./sources";
import { ViewSourcesContext } from "./viewSourcesContext";

export interface ViewSourcesProviderProps {
  readonly sources: ViewSources;
  readonly children: ReactNode;
}

/** Injects fixture sources in tests; production uses the default unavailable set. */
export function ViewSourcesProvider({ sources, children }: ViewSourcesProviderProps) {
  return <ViewSourcesContext.Provider value={sources}>{children}</ViewSourcesContext.Provider>;
}
