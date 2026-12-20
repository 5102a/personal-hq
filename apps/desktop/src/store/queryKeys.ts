/**
 * Query-key contract (`ARCHITECTURE.md` §3.3): every server snapshot key
 * strictly contains `{ factoryId, projectId, runId, revision }` so identically
 * named resources cannot leak across projects.
 *
 * Keys are built fail-closed: an incomplete scope throws instead of producing an
 * ambiguous key that two projects could share.
 */

/** `run` scopes must carry a `runId`; the other levels must not. */
export type QueryScopeLevel = "factory" | "project" | "run";

export interface QueryScope {
  readonly level: QueryScopeLevel;
  readonly factoryId: string;
  readonly projectId: string;
  readonly runId: string | null;
  readonly revision: number;
}

/** Identity used to decide which cached entries belong to a project. */
export interface ScopeSelector {
  readonly factoryId: string;
  readonly projectId: string;
}

export type DesktopQueryKey = readonly unknown[];

export const GLOBAL_QUERY_NAMESPACE = "global";
export const SCOPED_QUERY_NAMESPACE = "scoped";

function assertResource(resource: string): void {
  if (resource.trim().length === 0) {
    throw new Error("query key requires a non-empty resource name");
  }
}

function assertScope(scope: QueryScope): void {
  if (scope.factoryId.trim().length === 0) {
    throw new Error("scoped query key requires a non-empty factoryId");
  }
  if (scope.projectId.trim().length === 0) {
    throw new Error("scoped query key requires a non-empty projectId");
  }
  if (!Number.isInteger(scope.revision) || scope.revision < 0) {
    throw new Error("scoped query key requires a non-negative integer revision");
  }
  if (scope.level === "run") {
    if (scope.runId === null || scope.runId.trim().length === 0) {
      throw new Error("run-scoped query key requires a non-empty runId");
    }
  } else if (scope.runId !== null) {
    throw new Error(`query scope level "${scope.level}" must not carry a runId`);
  }
}

/**
 * Key for data that is not project-scoped (host status, PA catalog, AD Hub
 * probe, desktop.sqlite status). Never collides with a scoped key.
 */
export function globalQueryKey(
  resource: string,
  params: Readonly<Record<string, unknown>> = {},
): DesktopQueryKey {
  assertResource(resource);
  return [GLOBAL_QUERY_NAMESPACE, resource, params];
}

/**
 * Key for project-scoped data. The normalized scope copy is embedded so a
 * caller cannot mutate a key after the fact, and so a revision bump always
 * yields a distinct cache entry.
 */
export function scopedQueryKey(
  scope: QueryScope,
  resource: string,
  params: Readonly<Record<string, unknown>> = {},
): DesktopQueryKey {
  assertResource(resource);
  assertScope(scope);
  return [
    SCOPED_QUERY_NAMESPACE,
    {
      level: scope.level,
      factoryId: scope.factoryId,
      projectId: scope.projectId,
      runId: scope.runId,
      revision: scope.revision,
    },
    resource,
    params,
  ];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isScopeLevel(value: unknown): value is QueryScopeLevel {
  return value === "factory" || value === "project" || value === "run";
}

/** Reads the scope back out of a key; `null` for global or foreign keys. */
export function queryScopeOf(key: DesktopQueryKey): QueryScope | null {
  if (key[0] !== SCOPED_QUERY_NAMESPACE) {
    return null;
  }
  const raw = key[1];
  if (!isRecord(raw)) {
    return null;
  }
  const level = raw["level"];
  const factoryId = raw["factoryId"];
  const projectId = raw["projectId"];
  const runId = raw["runId"];
  const revision = raw["revision"];
  if (!isScopeLevel(level)) {
    return null;
  }
  if (typeof factoryId !== "string" || typeof projectId !== "string") {
    return null;
  }
  if (runId !== null && typeof runId !== "string") {
    return null;
  }
  if (typeof revision !== "number") {
    return null;
  }
  return { level, factoryId, projectId, runId, revision };
}

/** True when the key lives in the scoped namespace, well-formed or not. */
export function isScopedKey(key: DesktopQueryKey): boolean {
  return key[0] === SCOPED_QUERY_NAMESPACE;
}

/** True when the key belongs to the selected factory/project pair. */
export function belongsToScope(key: DesktopQueryKey, target: ScopeSelector): boolean {
  const scope = queryScopeOf(key);
  return scope !== null && scope.factoryId === target.factoryId && scope.projectId === target.projectId;
}

/**
 * True when the key is project-scoped and belongs to another project, or is a
 * malformed scoped key that cannot be attributed to the selected project.
 * Global keys are never foreign; they are not project data.
 */
export function isForeignScopedKey(key: DesktopQueryKey, target: ScopeSelector): boolean {
  if (!isScopedKey(key)) {
    return false;
  }
  const scope = queryScopeOf(key);
  if (scope === null) {
    return true;
  }
  return scope.factoryId !== target.factoryId || scope.projectId !== target.projectId;
}
