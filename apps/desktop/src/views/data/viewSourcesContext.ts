import { createContext, useContext } from "react";
import { DEFAULT_VIEW_SOURCES, type ViewSources } from "./sources";

export const ViewSourcesContext = createContext<ViewSources>(DEFAULT_VIEW_SOURCES);

export function useViewSources(): ViewSources {
  return useContext(ViewSourcesContext);
}
