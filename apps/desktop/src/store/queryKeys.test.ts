import { describe, expect, it } from "vitest";
import {
  GLOBAL_QUERY_NAMESPACE,
  SCOPED_QUERY_NAMESPACE,
  belongsToScope,
  globalQueryKey,
  isForeignScopedKey,
  isScopedKey,
  queryScopeOf,
  scopedQueryKey,
  type QueryScope,
} from "./queryKeys";

function projectScope(overrides: Partial<QueryScope> = {}): QueryScope {
  return {
    level: "project",
    factoryId: "factory-a",
    projectId: "proj-a",
    runId: null,
    revision: 1,
    ...overrides,
  };
}

describe("scopedQueryKey", () => {
  it("embeds every scope field required by ARCHITECTURE.md §3.3", () => {
    const key = scopedQueryKey(projectScope(), "overview");
    expect(key[0]).toBe(SCOPED_QUERY_NAMESPACE);
    expect(key[1]).toEqual({
      level: "project",
      factoryId: "factory-a",
      projectId: "proj-a",
      runId: null,
      revision: 1,
    });
    expect(key[2]).toBe("overview");
  });

  it("keeps identically named resources apart across projects", () => {
    const left = scopedQueryKey(projectScope({ projectId: "proj-a" }), "overview");
    const right = scopedQueryKey(projectScope({ projectId: "proj-b" }), "overview");
    expect(left).not.toEqual(right);
  });

  it("keeps identically named resources apart across factories", () => {
    const left = scopedQueryKey(projectScope({ factoryId: "factory-a" }), "overview");
    const right = scopedQueryKey(projectScope({ factoryId: "factory-b" }), "overview");
    expect(left).not.toEqual(right);
  });

  it("keeps snapshots apart across revisions", () => {
    const left = scopedQueryKey(projectScope({ revision: 1 }), "overview");
    const right = scopedQueryKey(projectScope({ revision: 2 }), "overview");
    expect(left).not.toEqual(right);
  });

  it("keeps run-scoped snapshots apart across runs", () => {
    const left = scopedQueryKey(
      projectScope({ level: "run", runId: "run-1" }),
      "session-output",
    );
    const right = scopedQueryKey(
      projectScope({ level: "run", runId: "run-2" }),
      "session-output",
    );
    expect(left).not.toEqual(right);
    expect(queryScopeOf(left)?.runId).toBe("run-1");
  });

  it("keeps different parameters apart", () => {
    const left = scopedQueryKey(projectScope(), "history", { after: 1 });
    const right = scopedQueryKey(projectScope(), "history", { after: 2 });
    expect(left).not.toEqual(right);
  });

  it("is stable for identical inputs", () => {
    expect(scopedQueryKey(projectScope(), "overview", { after: 1 })).toEqual(
      scopedQueryKey(projectScope(), "overview", { after: 1 }),
    );
  });

  it("snapshots the scope so a later mutation cannot rewrite a key", () => {
    const scope = projectScope();
    const key = scopedQueryKey(scope, "overview");
    (scope as { projectId: string }).projectId = "proj-b";
    expect(queryScopeOf(key)?.projectId).toBe("proj-a");
  });
});

describe("globalQueryKey", () => {
  it("uses a namespace that never collides with a scoped key", () => {
    expect(globalQueryKey("overview")[0]).toBe(GLOBAL_QUERY_NAMESPACE);
    expect(globalQueryKey("overview")).not.toEqual(scopedQueryKey(projectScope(), "overview"));
    expect(queryScopeOf(globalQueryKey("overview"))).toBeNull();
  });
});

describe("scope validation (fail-closed)", () => {
  const invalidScopes: readonly (readonly [string, QueryScope])[] = [
    ["empty factoryId", projectScope({ factoryId: "" })],
    ["blank factoryId", projectScope({ factoryId: "   " })],
    ["empty projectId", projectScope({ projectId: "" })],
    ["blank projectId", projectScope({ projectId: "  " })],
    ["negative revision", projectScope({ revision: -1 })],
    ["fractional revision", projectScope({ revision: 1.5 })],
    ["run level without runId", projectScope({ level: "run", runId: null })],
    ["run level with blank runId", projectScope({ level: "run", runId: "  " })],
    ["project level carrying a runId", projectScope({ level: "project", runId: "run-1" })],
    ["factory level carrying a runId", projectScope({ level: "factory", runId: "run-1" })],
  ];

  for (const [label, scope] of invalidScopes) {
    it(`rejects a scope with ${label}`, () => {
      expect(() => scopedQueryKey(scope, "overview")).toThrow();
    });
  }

  it("rejects an empty resource name", () => {
    expect(() => scopedQueryKey(projectScope(), " ")).toThrow();
    expect(() => globalQueryKey("")).toThrow();
  });
});

describe("scope predicates", () => {
  const target = { factoryId: "factory-a", projectId: "proj-a" };
  const ownKey = scopedQueryKey(projectScope(), "overview");
  const otherProjectKey = scopedQueryKey(projectScope({ projectId: "proj-b" }), "overview");
  const otherFactoryKey = scopedQueryKey(projectScope({ factoryId: "factory-b" }), "overview");
  const globalKey = globalQueryKey("desktop-status");

  it("round-trips the scope out of a scoped key", () => {
    expect(queryScopeOf(ownKey)).toEqual(projectScope());
  });

  it("returns null for keys that carry no scope", () => {
    expect(queryScopeOf(globalKey)).toBeNull();
    expect(queryScopeOf(["scoped", "not-a-scope", "overview"])).toBeNull();
    expect(queryScopeOf([])).toBeNull();
  });

  it("recognizes keys of the selected project", () => {
    expect(belongsToScope(ownKey, target)).toBe(true);
    expect(belongsToScope(otherProjectKey, target)).toBe(false);
    expect(belongsToScope(globalKey, target)).toBe(false);
  });

  it("treats other projects and factories as foreign, never global keys", () => {
    expect(isForeignScopedKey(otherProjectKey, target)).toBe(true);
    expect(isForeignScopedKey(otherFactoryKey, target)).toBe(true);
    expect(isForeignScopedKey(ownKey, target)).toBe(false);
    expect(isForeignScopedKey(globalKey, target)).toBe(false);
  });

  it("treats a malformed scoped key as foreign instead of leaving it cached", () => {
    const malformed = ["scoped", "not-a-scope", "overview"];
    expect(isScopedKey(ownKey)).toBe(true);
    expect(isScopedKey(malformed)).toBe(true);
    expect(isScopedKey(globalKey)).toBe(false);
    expect(isForeignScopedKey(malformed, target)).toBe(true);
    expect(belongsToScope(malformed, target)).toBe(false);
  });
});
