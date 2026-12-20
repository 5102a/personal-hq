import { describe, expect, it, vi } from "vitest";
import {
  clearScopedProjectCaches,
  createDesktopQueryClient,
  isolateProjectScope,
} from "./queryClient";
import { globalQueryKey, scopedQueryKey, type QueryScope } from "./queryKeys";

function projectScope(projectId: string, revision = 1): QueryScope {
  return { level: "project", factoryId: "factory-a", projectId, runId: null, revision };
}

describe("createDesktopQueryClient", () => {
  it("never retries automatically and keeps the documented stale time", () => {
    const queries = createDesktopQueryClient().getDefaultOptions().queries;
    expect(queries?.retry).toBe(false);
    expect(queries?.staleTime).toBe(15_000);
    expect(queries?.refetchOnWindowFocus).toBe(false);
  });

  it("honours explicit cache lifetimes", () => {
    const queries = createDesktopQueryClient({ staleTime: 1_000, gcTime: 2_000 }).getDefaultOptions()
      .queries;
    expect(queries?.staleTime).toBe(1_000);
    expect(queries?.gcTime).toBe(2_000);
  });

  it("surfaces a failure after a single attempt instead of replaying the request", async () => {
    const client = createDesktopQueryClient();
    const queryFn = vi.fn().mockRejectedValue(new Error("host unavailable"));
    await expect(
      client.fetchQuery({ queryKey: globalQueryKey("pa-brief"), queryFn }),
    ).rejects.toThrow("host unavailable");
    expect(queryFn).toHaveBeenCalledTimes(1);
  });
});

describe("isolateProjectScope", () => {
  it("drops other projects' snapshots and keeps the selected project and global data", () => {
    const client = createDesktopQueryClient();
    const ownOverview = scopedQueryKey(projectScope("proj-a"), "overview");
    const ownSessions = scopedQueryKey(projectScope("proj-a"), "sessions");
    const otherOverview = scopedQueryKey(projectScope("proj-b"), "overview");
    const otherFactory = scopedQueryKey(
      { ...projectScope("proj-a"), factoryId: "factory-b" },
      "overview",
    );
    const globalStatus = globalQueryKey("desktop-status");

    for (const key of [ownOverview, ownSessions, otherOverview, otherFactory, globalStatus]) {
      client.setQueryData(key, { key: "cached" });
    }

    const removed = isolateProjectScope(client, { factoryId: "factory-a", projectId: "proj-a" });

    expect(removed).toBe(2);
    expect(client.getQueryData(otherOverview)).toBeUndefined();
    expect(client.getQueryData(otherFactory)).toBeUndefined();
    expect(client.getQueryData(ownOverview)).toEqual({ key: "cached" });
    expect(client.getQueryData(ownSessions)).toEqual({ key: "cached" });
    expect(client.getQueryData(globalStatus)).toEqual({ key: "cached" });
  });

  it("is a no-op when no foreign snapshot is cached", () => {
    const client = createDesktopQueryClient();
    client.setQueryData(scopedQueryKey(projectScope("proj-a"), "overview"), { key: "cached" });
    expect(isolateProjectScope(client, { factoryId: "factory-a", projectId: "proj-a" })).toBe(0);
    expect(client.getQueryData(scopedQueryKey(projectScope("proj-a"), "overview"))).toEqual({
      key: "cached",
    });
  });

  it("drops malformed scoped keys while keeping global data", () => {
    const client = createDesktopQueryClient();
    const malformed = ["scoped", "not-a-scope", "overview"];
    const globalStatus = globalQueryKey("desktop-status");
    client.setQueryData(malformed, { key: "cached" });
    client.setQueryData(globalStatus, { key: "cached" });

    expect(isolateProjectScope(client, { factoryId: "factory-a", projectId: "proj-a" })).toBe(1);
    expect(client.getQueryData(malformed)).toBeUndefined();
    expect(client.getQueryData(globalStatus)).toEqual({ key: "cached" });
  });
});

describe("clearScopedProjectCaches", () => {
  it("drops every scoped snapshot and keeps global data", () => {
    const client = createDesktopQueryClient();
    const own = scopedQueryKey(projectScope("proj-a"), "overview");
    const other = scopedQueryKey(projectScope("proj-b"), "overview");
    const malformed = ["scoped", "not-a-scope", "overview"];
    const globalStatus = globalQueryKey("desktop-status");
    for (const key of [own, other, malformed, globalStatus]) {
      client.setQueryData(key, { key: "cached" });
    }

    expect(clearScopedProjectCaches(client)).toBe(3);
    expect(client.getQueryData(own)).toBeUndefined();
    expect(client.getQueryData(other)).toBeUndefined();
    expect(client.getQueryData(malformed)).toBeUndefined();
    expect(client.getQueryData(globalStatus)).toEqual({ key: "cached" });
  });

  it("is a no-op when only global snapshots are cached", () => {
    const client = createDesktopQueryClient();
    client.setQueryData(globalQueryKey("desktop-status"), { key: "cached" });
    expect(clearScopedProjectCaches(client)).toBe(0);
    expect(client.getQueryData(globalQueryKey("desktop-status"))).toEqual({ key: "cached" });
  });
});
