import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "../engine/gate.js";
import { claim, digest } from "../state/actions.js";
import { matchesAnyGlob, matchesGlob, normalizePosixPath } from "../workspace/scope.js";
import { validateDag, type DagTaskNode, type ParallelPlan } from "./dag.js";

export const DEFAULT_SCOPE_LOCK_TTL_MS = 5 * 60 * 1000;

type NfaCharTransition =
  | { kind: "literal"; char: string; to: number }
  | { kind: "non_slash"; to: number }
  | { kind: "any"; to: number };

interface GlobNfa {
  start: number;
  accept: number;
  eps: number[][];
  edges: NfaCharTransition[][];
}

function compileGlobNfa(normalizedPattern: string): GlobNfa {
  const eps: number[][] = [];
  const edges: NfaCharTransition[][] = [];
  const addState = (): number => {
    const id = eps.length;
    eps.push([]);
    edges.push([]);
    return id;
  };

  const start = addState();
  let cur = start;
  let i = 0;

  while (i < normalizedPattern.length) {
    const ch = normalizedPattern[i]!;
    if (ch === "*") {
      if (normalizedPattern[i + 1] === "*") {
        if (normalizedPattern[i + 2] === "/") {
          // Matches (?:.*/)? — either skip or consume arbitrary chars ending in "/"
          const loop = addState();
          const after = addState();
          eps[cur]!.push(after, loop);
          edges[loop]!.push({ kind: "any", to: loop });
          edges[loop]!.push({ kind: "literal", char: "/", to: after });
          cur = after;
          i += 3;
          continue;
        }
        // Matches .*
        const loop = addState();
        const after = addState();
        eps[cur]!.push(loop);
        edges[loop]!.push({ kind: "any", to: loop });
        eps[loop]!.push(after);
        cur = after;
        i += 2;
        continue;
      }
      // Matches [^/]*
      const loop = addState();
      const after = addState();
      eps[cur]!.push(loop);
      edges[loop]!.push({ kind: "non_slash", to: loop });
      eps[loop]!.push(after);
      cur = after;
      i += 1;
      continue;
    }

    if (ch === "?") {
      const after = addState();
      edges[cur]!.push({ kind: "non_slash", to: after });
      cur = after;
      i += 1;
      continue;
    }

    const after = addState();
    edges[cur]!.push({ kind: "literal", char: ch, to: after });
    cur = after;
    i += 1;
  }

  return { start, accept: cur, eps, edges };
}

function charTransitionsIntersect(a: NfaCharTransition, b: NfaCharTransition): boolean {
  if (a.kind === "any" || b.kind === "any") return true;
  if (a.kind === "non_slash" && b.kind === "non_slash") return true;
  if (a.kind === "literal" && b.kind === "literal") return a.char === b.char;
  if (a.kind === "literal" && b.kind === "non_slash") return a.char !== "/";
  if (b.kind === "literal" && a.kind === "non_slash") return b.char !== "/";
  return true;
}

function hasGlobWildcards(normalizedPattern: string): boolean {
  return normalizedPattern.includes("*") || normalizedPattern.includes("?");
}

function isUnconstrainedGlob(normalizedPattern: string): boolean {
  return normalizedPattern === "**" || normalizedPattern === "**/*";
}

/**
 * Conservative static intersection check for normalized path globs.
 * Returns true if any path could satisfy both patterns, false only when disjoint.
 */
export function globsOverlap(patternA: string, patternB: string): boolean {
  const a = normalizePosixPath(patternA);
  const b = normalizePosixPath(patternB);
  if (!a || !b) return false;
  if (a === b) return true;
  if (isUnconstrainedGlob(a) || isUnconstrainedGlob(b)) return true;

  const aWild = hasGlobWildcards(a);
  const bWild = hasGlobWildcards(b);
  if (!aWild) return matchesGlob(a, b);
  if (!bWild) return matchesGlob(b, a);

  const nfaA = compileGlobNfa(a);
  const nfaB = compileGlobNfa(b);
  const stride = nfaB.eps.length;
  const visited = new Set<number>();
  const queue: number[] = [nfaA.start * stride + nfaB.start];
  visited.add(queue[0]!);
  let head = 0;

  // Safety cap for pathological inputs: conservatively assume overlap.
  const MAX_PRODUCT_STATES = 100_000;

  while (head < queue.length) {
    const code = queue[head++]!;
    const sA = Math.floor(code / stride);
    const sB = code % stride;

    if (sA === nfaA.accept && sB === nfaB.accept) {
      return true;
    }

    const pushState = (nextA: number, nextB: number): boolean => {
      const nextCode = nextA * stride + nextB;
      if (!visited.has(nextCode)) {
        if (visited.size >= MAX_PRODUCT_STATES) {
          return false;
        }
        visited.add(nextCode);
        queue.push(nextCode);
      }
      return true;
    };

    for (const nextA of nfaA.eps[sA]!) {
      if (!pushState(nextA, sB)) return true;
    }
    for (const nextB of nfaB.eps[sB]!) {
      if (!pushState(sA, nextB)) return true;
    }

    for (const edgeA of nfaA.edges[sA]!) {
      for (const edgeB of nfaB.edges[sB]!) {
        if (charTransitionsIntersect(edgeA, edgeB)) {
          if (!pushState(edgeA.to, edgeB.to)) return true;
        }
      }
    }
  }

  return false;
}

export function pathsOverlap(pathsA: readonly string[], pathsB: readonly string[]): boolean {
  if (pathsA.length === 0 || pathsB.length === 0) return false;
  for (const rawA of pathsA) {
    const normA = normalizePosixPath(rawA);
    if (!normA) continue;
    if (!hasGlobWildcards(normA) && matchesAnyGlob(normA, pathsB)) {
      return true;
    }
    for (const rawB of pathsB) {
      if (globsOverlap(rawA, rawB)) {
        return true;
      }
    }
  }
  return false;
}

function effectiveAllowedPaths(node: DagTaskNode): string[] {
  if (node.allowedPaths === undefined) {
    return ["**/*"];
  }
  return node.allowedPaths.map(normalizePosixPath).filter(Boolean);
}

function buildAncestorMap(nodes: readonly DagTaskNode[]): Map<string, Set<string>> {
  const nodeIds = new Set(nodes.map((n) => n.id));
  const depsById = new Map<string, string[]>();
  for (const node of nodes) {
    depsById.set(
      node.id,
      (node.dependsOn ?? []).filter((d) => nodeIds.has(d))
    );
  }

  const ancestors = new Map<string, Set<string>>();
  for (const node of nodes) {
    const visited = new Set<string>();
    const stack = [...(depsById.get(node.id) ?? [])];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur === node.id || visited.has(cur)) continue;
      visited.add(cur);
      for (const parent of depsById.get(cur) ?? []) {
        if (!visited.has(parent)) {
          stack.push(parent);
        }
      }
    }
    ancestors.set(node.id, visited);
  }
  return ancestors;
}

function computeOverlapDetails(
  nodeA: DagTaskNode,
  nodeB: DagTaskNode
): ScopeOverlap | undefined {
  const patternsA = effectiveAllowedPaths(nodeA);
  const patternsB = effectiveAllowedPaths(nodeB);
  const overlappingPairs: Array<{ patternA: string; patternB: string }> = [];

  for (const pA of patternsA) {
    for (const pB of patternsB) {
      if (globsOverlap(pA, pB)) {
        overlappingPairs.push({ patternA: pA, patternB: pB });
      }
    }
  }

  if (overlappingPairs.length === 0) {
    return undefined;
  }

  const sortedIds = [nodeA.id, nodeB.id].sort();
  const normalizedPairs = overlappingPairs
    .map((p) => [p.patternA, p.patternB].sort().join("|"))
    .sort();
  const lockKey = `scope:${digest([sortedIds, normalizedPairs]).slice(0, 16)}`;

  return {
    taskA: nodeA.id,
    taskB: nodeB.id,
    patternsA,
    patternsB,
    overlappingPairs,
    lockKey,
  };
}

export interface ScopeOverlap {
  taskA: string;
  taskB: string;
  patternsA: string[];
  patternsB: string[];
  overlappingPairs: Array<{ patternA: string; patternB: string }>;
  lockKey: string;
}

export interface ScopeOverlapReport {
  overlaps: ScopeOverlap[];
  hasConflicts: boolean;
}

export function detectScopeOverlaps(nodes: DagTaskNode[]): ScopeOverlapReport {
  const ancestors = buildAncestorMap(nodes);
  const overlaps: ScopeOverlap[] = [];

  for (let i = 0; i < nodes.length; i++) {
    const nodeA = nodes[i]!;
    for (let j = i + 1; j < nodes.length; j++) {
      const nodeB = nodes[j]!;
      const aAncestors = ancestors.get(nodeA.id)!;
      const bAncestors = ancestors.get(nodeB.id)!;
      if (aAncestors.has(nodeB.id) || bAncestors.has(nodeA.id)) {
        continue;
      }
      const overlap = computeOverlapDetails(nodeA, nodeB);
      if (overlap) {
        overlaps.push(overlap);
      }
    }
  }

  return {
    overlaps,
    hasConflicts: overlaps.length > 0,
  };
}

export type ScopeOverlapPolicy = "auto_serialize" | "shared_lock";

export interface ScopeOverlapResolution {
  plan: ParallelPlan;
  policy: ScopeOverlapPolicy;
  overlaps: ScopeOverlap[];
  addedEdges: Array<{ from: string; to: string }>;
  lockKeysByTask: Record<string, string[]>;
}

export function resolveScopeOverlaps(
  plan: ParallelPlan,
  policy: ScopeOverlapPolicy = "auto_serialize"
): ScopeOverlapResolution {
  const clonedNodes: DagTaskNode[] = plan.nodes.map((node) => ({
    ...node,
    dependsOn: [...(node.dependsOn ?? [])],
    ...(node.allowedPaths ? { allowedPaths: [...node.allowedPaths] } : {}),
    ...(node.forbiddenPaths ? { forbiddenPaths: [...node.forbiddenPaths] } : {}),
    ...(node.lockKeys ? { lockKeys: [...node.lockKeys] } : {}),
  }));

  const validation = validateDag(clonedNodes);
  if (!validation.valid) {
    throw new Error(`Cannot resolve scope overlaps for invalid DAG: ${validation.errors.join("; ")}`);
  }

  const nodeById = new Map(clonedNodes.map((n) => [n.id, n]));
  const initialReport = detectScopeOverlaps(clonedNodes);
  const addedEdges: Array<{ from: string; to: string }> = [];
  const lockKeysByTask: Record<string, string[]> = {};

  if (policy === "auto_serialize") {
    // Iterate in topological order: adding edge (u -> v) where u precedes v in topoOrder
    // preserves topoOrder and guarantees acyclicity.
    const topo = validation.topoOrder;
    let ancestors = buildAncestorMap(clonedNodes);

    for (let i = 0; i < topo.length; i++) {
      const idA = topo[i]!;
      const nodeA = nodeById.get(idA)!;
      for (let j = i + 1; j < topo.length; j++) {
        const idB = topo[j]!;
        const nodeB = nodeById.get(idB)!;

        // Since idA precedes idB in topoOrder, idB cannot be an ancestor of idA.
        if (ancestors.get(idB)!.has(idA)) {
          continue;
        }

        const overlap = computeOverlapDetails(nodeA, nodeB);
        if (overlap) {
          if (!nodeB.dependsOn.includes(idA)) {
            nodeB.dependsOn.push(idA);
            addedEdges.push({ from: idA, to: idB });
            // Recompute ancestors so subsequent pairs benefit from transitive serialization.
            ancestors = buildAncestorMap(clonedNodes);
          }
        }
      }
    }
  } else {
    for (const overlap of initialReport.overlaps) {
      for (const taskId of [overlap.taskA, overlap.taskB]) {
        const node = nodeById.get(taskId)!;
        const keys = new Set(node.lockKeys ?? []);
        keys.add(overlap.lockKey);
        node.lockKeys = [...keys].sort();
        lockKeysByTask[taskId] = [...node.lockKeys];
      }
    }
  }

  for (const node of clonedNodes) {
    if (node.lockKeys && node.lockKeys.length > 0 && !lockKeysByTask[node.id]) {
      lockKeysByTask[node.id] = [...node.lockKeys];
    }
  }

  return {
    plan: {
      ...plan,
      nodes: clonedNodes,
    },
    policy,
    overlaps: initialReport.overlaps,
    addedEdges,
    lockKeysByTask,
  };
}

export interface ScopeLockRecord {
  key: string;
  ownerRunId: string;
  taskId: string;
  paths: string[];
  acquiredAtMs: number;
  renewedAtMs: number;
  expiresAtMs: number;
  ttlMs: number;
}

interface ScopeLockStore {
  version: 1;
  locks: ScopeLockRecord[];
}

export interface ScopeLockManagerOptions {
  homeDir: string;
  defaultTtlMs?: number;
  storeFileName?: string;
}

export interface AcquireScopeLockInput {
  key: string;
  ownerRunId: string;
  taskId: string;
  paths?: string[];
  ttlMs?: number;
  nowMs?: number;
}

export interface ScopeLockConflictOwner {
  key: string;
  ownerRunId: string;
  taskId: string;
  paths: string[];
  expiresAtMs: number;
}

export type AcquireScopeLockResult =
  | { acquired: true; lock: ScopeLockRecord; reapedCount: number }
  | { acquired: false; conflictOwner: ScopeLockConflictOwner; reapedCount: number };

export interface RenewScopeLockInput {
  key: string;
  ownerRunId: string;
  taskId: string;
  ttlMs?: number;
  nowMs?: number;
}

export interface RenewScopeLockResult {
  renewed: boolean;
  lock?: ScopeLockRecord;
  reason?: string;
}

export interface ReleaseScopeLockInput {
  key: string;
  ownerRunId: string;
  taskId?: string;
  nowMs?: number;
}

export interface ReleaseOwnerLocksInput {
  ownerRunId: string;
  taskId?: string;
  nowMs?: number;
}

const claimPause = new Int32Array(new SharedArrayBuffer(4));

function claimWithRetry(lockFilePath: string, timeoutMs = 250): () => void {
  const deadline = performance.now() + timeoutMs;
  for (let attempt = 0; ; attempt++) {
    try {
      return claim(lockFilePath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const msg = (err as Error)?.message ?? "";
      const retryable = code === "EEXIST" || msg === "Target already in use";
      if (!retryable || performance.now() >= deadline) {
        throw err;
      }
      const waitMs = Math.min(25, 2 + attempt * 2);
      Atomics.wait(claimPause, 0, 0, waitMs);
    }
  }
}

function assertNonEmptyField(value: string, name: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${name} must be a non-empty string`);
  }
}

function resolveTtlMs(ttlMs: number | undefined, fallback: number): number {
  const value = ttlMs ?? fallback;
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`ttlMs must be a positive finite number, got ${String(value)}`);
  }
  return value;
}

function resolveNowMs(nowMs: number | undefined): number {
  const value = nowMs ?? Date.now();
  if (!Number.isFinite(value)) {
    throw new Error(`nowMs must be a finite number, got ${String(value)}`);
  }
  return value;
}

function cloneLockRecord(record: ScopeLockRecord): ScopeLockRecord {
  return {
    ...record,
    paths: [...record.paths],
  };
}

export class ScopeLockManager {
  readonly homeDir: string;
  readonly storePath: string;
  readonly claimPath: string;
  readonly defaultTtlMs: number;

  constructor(optionsOrHomeDir: string | ScopeLockManagerOptions) {
    if (typeof optionsOrHomeDir === "string") {
      assertNonEmptyField(optionsOrHomeDir, "homeDir");
      this.homeDir = optionsOrHomeDir;
      this.defaultTtlMs = DEFAULT_SCOPE_LOCK_TTL_MS;
      this.storePath = path.join(this.homeDir, "parallel-locks.json");
    } else {
      assertNonEmptyField(optionsOrHomeDir.homeDir, "homeDir");
      this.homeDir = optionsOrHomeDir.homeDir;
      this.defaultTtlMs = resolveTtlMs(optionsOrHomeDir.defaultTtlMs, DEFAULT_SCOPE_LOCK_TTL_MS);
      this.storePath = path.join(
        this.homeDir,
        optionsOrHomeDir.storeFileName ?? "parallel-locks.json"
      );
    }
    this.claimPath = `${this.storePath}.claim.lock`;
  }

  private withStore<T>(
    nowMs: number,
    fn: (activeLocks: ScopeLockRecord[], reapedCount: number) => {
      nextLocks?: ScopeLockRecord[];
      result: T;
    }
  ): T {
    const release = claimWithRetry(this.claimPath);
    try {
      let store: ScopeLockStore = { version: 1, locks: [] };
      const storeExists = fs.existsSync(this.storePath);
      if (storeExists) {
        const raw = JSON.parse(fs.readFileSync(this.storePath, "utf8")) as Partial<ScopeLockStore>;
        if (Array.isArray(raw.locks)) {
          store = { version: 1, locks: raw.locks };
        }
      }

      const activeLocks = store.locks.filter((lock) => lock.expiresAtMs > nowMs);
      const reapedCount = store.locks.length - activeLocks.length;

      const { nextLocks, result } = fn(activeLocks, reapedCount);

      if (nextLocks !== undefined) {
        writeJsonAtomic(this.storePath, { version: 1, locks: nextLocks } satisfies ScopeLockStore);
      } else if (reapedCount > 0 && storeExists) {
        writeJsonAtomic(this.storePath, { version: 1, locks: activeLocks } satisfies ScopeLockStore);
      }

      return result;
    } finally {
      release();
    }
  }

  acquireScopeLock(input: AcquireScopeLockInput): AcquireScopeLockResult {
    assertNonEmptyField(input.key, "key");
    assertNonEmptyField(input.ownerRunId, "ownerRunId");
    assertNonEmptyField(input.taskId, "taskId");

    const nowMs = resolveNowMs(input.nowMs);
    const ttlMs = resolveTtlMs(input.ttlMs, this.defaultTtlMs);
    const normalizedPaths = (input.paths ?? []).map(normalizePosixPath).filter(Boolean);

    return this.withStore<AcquireScopeLockResult>(nowMs, (activeLocks, reapedCount) => {
      for (const existing of activeLocks) {
        const sameOwner =
          existing.ownerRunId === input.ownerRunId && existing.taskId === input.taskId;
        if (sameOwner) continue;

        const keyConflict = existing.key === input.key;
        const pathConflict =
          normalizedPaths.length > 0 &&
          existing.paths.length > 0 &&
          pathsOverlap(existing.paths, normalizedPaths);

        if (keyConflict || pathConflict) {
          return {
            result: {
              acquired: false,
              conflictOwner: {
                key: existing.key,
                ownerRunId: existing.ownerRunId,
                taskId: existing.taskId,
                paths: [...existing.paths],
                expiresAtMs: existing.expiresAtMs,
              },
              reapedCount,
            },
          };
        }
      }

      const existingIdx = activeLocks.findIndex(
        (lock) =>
          lock.key === input.key &&
          lock.ownerRunId === input.ownerRunId &&
          lock.taskId === input.taskId
      );

      const nextRecord: ScopeLockRecord = {
        key: input.key,
        ownerRunId: input.ownerRunId,
        taskId: input.taskId,
        paths: normalizedPaths,
        acquiredAtMs: existingIdx >= 0 ? activeLocks[existingIdx]!.acquiredAtMs : nowMs,
        renewedAtMs: nowMs,
        expiresAtMs: nowMs + ttlMs,
        ttlMs,
      };

      const nextLocks = [...activeLocks];
      if (existingIdx >= 0) {
        nextLocks[existingIdx] = nextRecord;
      } else {
        nextLocks.push(nextRecord);
      }

      return {
        nextLocks,
        result: {
          acquired: true,
          lock: cloneLockRecord(nextRecord),
          reapedCount,
        },
      };
    });
  }

  renewScopeLock(input: RenewScopeLockInput): RenewScopeLockResult {
    assertNonEmptyField(input.key, "key");
    assertNonEmptyField(input.ownerRunId, "ownerRunId");
    assertNonEmptyField(input.taskId, "taskId");

    const nowMs = resolveNowMs(input.nowMs);
    const ttlOverride = input.ttlMs;
    if (ttlOverride !== undefined) {
      resolveTtlMs(ttlOverride, this.defaultTtlMs);
    }

    return this.withStore<RenewScopeLockResult>(nowMs, (activeLocks) => {
      const idx = activeLocks.findIndex(
        (lock) =>
          lock.key === input.key &&
          lock.ownerRunId === input.ownerRunId &&
          lock.taskId === input.taskId
      );
      if (idx < 0) {
        return {
          result: {
            renewed: false,
            reason: "Lock not found or expired",
          },
        };
      }

      const existing = activeLocks[idx]!;
      const ttlMs = ttlOverride ?? existing.ttlMs;
      const updated: ScopeLockRecord = {
        ...existing,
        paths: [...existing.paths],
        renewedAtMs: nowMs,
        ttlMs,
        expiresAtMs: nowMs + ttlMs,
      };

      const nextLocks = [...activeLocks];
      nextLocks[idx] = updated;

      return {
        nextLocks,
        result: {
          renewed: true,
          lock: cloneLockRecord(updated),
        },
      };
    });
  }

  releaseScopeLock(input: ReleaseScopeLockInput): { released: boolean; releasedCount: number } {
    assertNonEmptyField(input.key, "key");
    assertNonEmptyField(input.ownerRunId, "ownerRunId");

    const nowMs = resolveNowMs(input.nowMs);
    return this.withStore(nowMs, (activeLocks) => {
      const nextLocks = activeLocks.filter(
        (lock) =>
          !(
            lock.key === input.key &&
            lock.ownerRunId === input.ownerRunId &&
            (input.taskId === undefined || lock.taskId === input.taskId)
          )
      );
      const releasedCount = activeLocks.length - nextLocks.length;
      return {
        ...(releasedCount > 0 ? { nextLocks } : {}),
        result: {
          released: releasedCount > 0,
          releasedCount,
        },
      };
    });
  }

  releaseOwnerLocks(
    input: ReleaseOwnerLocksInput | string
  ): { releasedCount: number; releasedKeys: string[] } {
    const opts: ReleaseOwnerLocksInput =
      typeof input === "string" ? { ownerRunId: input } : input;
    assertNonEmptyField(opts.ownerRunId, "ownerRunId");

    const nowMs = resolveNowMs(opts.nowMs);
    return this.withStore(nowMs, (activeLocks) => {
      const releasedKeys: string[] = [];
      const nextLocks: ScopeLockRecord[] = [];

      for (const lock of activeLocks) {
        const matches =
          lock.ownerRunId === opts.ownerRunId &&
          (opts.taskId === undefined || lock.taskId === opts.taskId);
        if (matches) {
          releasedKeys.push(lock.key);
        } else {
          nextLocks.push(lock);
        }
      }

      return {
        ...(releasedKeys.length > 0 ? { nextLocks } : {}),
        result: {
          releasedCount: releasedKeys.length,
          releasedKeys,
        },
      };
    });
  }

  listActiveLocks(nowMs?: number): ScopeLockRecord[] {
    const ts = resolveNowMs(nowMs);
    if (!fs.existsSync(this.storePath)) {
      return [];
    }
    return this.withStore(ts, (activeLocks) => ({
      result: activeLocks.map(cloneLockRecord),
    }));
  }
}
