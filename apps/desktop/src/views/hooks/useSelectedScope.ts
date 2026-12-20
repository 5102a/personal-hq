import { useMemo } from "react";
import type { ScopeSelector } from "../../store/queryKeys";
import { selectedScopeOf, useWorkbenchStore } from "../../store/workbenchStore";

/** Selected factory/project pair, or `null` for the global scope. */
export function useSelectedScope(): ScopeSelector | null {
  const selectedFactoryId = useWorkbenchStore((state) => state.selectedFactoryId);
  const selectedProjectId = useWorkbenchStore((state) => state.selectedProjectId);
  return useMemo(
    () => selectedScopeOf({ selectedFactoryId, selectedProjectId }),
    [selectedFactoryId, selectedProjectId],
  );
}
