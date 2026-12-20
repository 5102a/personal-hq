import { QueryClient } from "@tanstack/react-query";
import { isForeignScopedKey, isScopedKey, type ScopeSelector } from "./queryKeys";

export interface DesktopQueryClientOptions {
  readonly staleTime?: number;
  readonly gcTime?: number;
}

/**
 * Query client for the desktop renderer.
 *
 * `retry: false` is a security property, not a tuning choice: the renderer must
 * never replay a request on its own (`ARCHITECTURE.md` §3.8 — writes are never
 * replayed, and read retries are the Rust host's decision).
 */
export function createDesktopQueryClient(options: DesktopQueryClientOptions = {}): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: options.staleTime ?? 15_000,
        gcTime: options.gcTime ?? 5 * 60_000,
        retry: false,
        refetchOnWindowFocus: false,
      },
    },
  });
}

/**
 * Drops every cached entry that belongs to another factory/project pair.
 *
 * Distinct keys already prevent cross-project reads; this additionally makes
 * sure a previous project's snapshots are not retained in memory after the
 * selection changes. Returns the number of removed entries.
 */
export function isolateProjectScope(client: QueryClient, target: ScopeSelector): number {
  const cache = client.getQueryCache();
  const foreign = cache.findAll({
    predicate: (query) => isForeignScopedKey(query.queryKey, target),
  });
  for (const query of foreign) {
    cache.remove(query);
  }
  return foreign.length;
}

/**
 * Drops every project-scoped snapshot — including malformed scoped keys that
 * cannot be attributed to a project — while keeping global data. Used when the
 * project selection is cleared.
 */
export function clearScopedProjectCaches(client: QueryClient): number {
  const cache = client.getQueryCache();
  const scoped = cache.findAll({
    predicate: (query) => isScopedKey(query.queryKey),
  });
  for (const query of scoped) {
    cache.remove(query);
  }
  return scoped.length;
}
