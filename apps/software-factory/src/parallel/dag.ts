export type ParallelFailurePolicy = "isolate" | "fail_fast";

export type DagTaskStatus =
  | "pending"
  | "ready"
  | "running"
  | "passed"
  | "failed"
  | "rolled_back"
  | "blocked";

export interface DagTaskNode {
  id: string;
  specId?: string;
  title?: string;
  role?: string;
  dependsOn: string[];
  allowedPaths?: string[];
  forbiddenPaths?: string[];
  joinGate?: boolean;
  failurePolicy?: ParallelFailurePolicy;
  estimatedDurationMs?: number;
  status?: DagTaskStatus;
  lockKeys?: string[];
}

export interface ParallelPlan {
  planId: string;
  factoryId: string;
  projectId: string;
  requirementId: string;
  baseSha?: string;
  integrationBranch?: string;
  failurePolicy: ParallelFailurePolicy;
  nodes: DagTaskNode[];
  createdAt: string;
}

export interface DagValidationResult {
  valid: boolean;
  topoOrder: string[];
  errors: string[];
  cycle?: string[];
}

export interface CriticalPathAnalysis {
  criticalPathIds: string[];
  totalEstimatedMs: number;
  slackById: Record<string, number>;
}

function findCyclePath(
  ids: readonly string[],
  dependentsById: Map<string, string[]>
): string[] | undefined {
  // 0 = unvisited, 1 = visiting (on stack), 2 = visited
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];

  const dfs = (u: string): string[] | undefined => {
    color.set(u, 1);
    stack.push(u);
    const neighbors = dependentsById.get(u) ?? [];
    for (const v of neighbors) {
      const state = color.get(v) ?? 0;
      if (state === 1) {
        const idx = stack.indexOf(v);
        return [...stack.slice(idx), v];
      }
      if (state === 0) {
        const found = dfs(v);
        if (found) return found;
      }
    }
    stack.pop();
    color.set(u, 2);
    return undefined;
  };

  for (const id of ids) {
    if ((color.get(id) ?? 0) === 0) {
      const found = dfs(id);
      if (found) return found;
    }
  }
  return undefined;
}

export function validateDag(nodes: DagTaskNode[]): DagValidationResult {
  const errors: string[] = [];
  const nodeById = new Map<string, DagTaskNode>();
  const orderedIds: string[] = [];

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (typeof node.id !== "string" || node.id.trim().length === 0) {
      errors.push(`Task node at index ${i} has an empty id`);
      continue;
    }
    if (nodeById.has(node.id)) {
      errors.push(`Duplicate task node id: ${node.id}`);
      continue;
    }
    nodeById.set(node.id, node);
    orderedIds.push(node.id);
  }

  const dependentsById = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  for (const id of orderedIds) {
    dependentsById.set(id, []);
    inDegree.set(id, 0);
  }

  let selfCycle: string[] | undefined;

  for (const id of orderedIds) {
    const node = nodeById.get(id)!;
    const seenDeps = new Set<string>();
    for (const dep of node.dependsOn ?? []) {
      if (dep === id) {
        errors.push(`Task '${id}' cannot depend on itself`);
        selfCycle ??= [id, id];
        continue;
      }
      if (!nodeById.has(dep)) {
        errors.push(`Task '${id}' references missing dependency '${dep}'`);
        continue;
      }
      if (seenDeps.has(dep)) continue;
      seenDeps.add(dep);
      dependentsById.get(dep)!.push(id);
      inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
    }
  }

  // Kahn's algorithm preserving deterministic input order for zero-in-degree frontier
  const queue: string[] = [];
  for (const id of orderedIds) {
    if ((inDegree.get(id) ?? 0) === 0) {
      queue.push(id);
    }
  }

  const topoOrder: string[] = [];
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++]!;
    topoOrder.push(u);
    for (const v of dependentsById.get(u) ?? []) {
      const nextDeg = (inDegree.get(v) ?? 0) - 1;
      inDegree.set(v, nextDeg);
      if (nextDeg === 0) {
        queue.push(v);
      }
    }
  }

  let cycle: string[] | undefined;
  if (topoOrder.length < orderedIds.length) {
    cycle = findCyclePath(orderedIds, dependentsById) ?? selfCycle;
    if (cycle) {
      errors.push(`Cycle detected in DAG: ${cycle.join(" -> ")}`);
    } else {
      errors.push("Cycle detected in DAG");
    }
  } else if (selfCycle) {
    cycle = selfCycle;
  }

  const valid = errors.length === 0;
  return {
    valid,
    topoOrder: valid ? topoOrder : [],
    errors,
    ...(cycle ? { cycle } : {}),
  };
}

function collectTransitiveDependentSet(
  nodes: readonly DagTaskNode[],
  rootId: string
): Set<string> {
  const dependentsById = new Map<string, string[]>();
  for (const node of nodes) {
    for (const dep of node.dependsOn ?? []) {
      const list = dependentsById.get(dep);
      if (list) {
        list.push(node.id);
      } else {
        dependentsById.set(dep, [node.id]);
      }
    }
  }

  const visited = new Set<string>([rootId]);
  const queue: string[] = [rootId];
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++]!;
    for (const next of dependentsById.get(cur) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  visited.delete(rootId);
  return visited;
}

export function getReadyTasks(
  plan: ParallelPlan,
  stateById: Record<string, DagTaskStatus>
): DagTaskNode[] {
  const nodeById = new Map(plan.nodes.map((n) => [n.id, n]));
  const statusOf = (id: string): DagTaskStatus =>
    stateById[id] ?? nodeById.get(id)?.status ?? "pending";

  const anyFailed = plan.nodes.some((n) => statusOf(n.id) === "failed");

  const ready: DagTaskNode[] = [];
  for (const node of plan.nodes) {
    const status = statusOf(node.id);
    if (status !== "pending" && status !== "ready") {
      continue;
    }

    const effectivePolicy = node.failurePolicy ?? plan.failurePolicy;
    if (anyFailed && effectivePolicy === "fail_fast") {
      continue;
    }

    const deps = node.dependsOn ?? [];
    if (deps.length > 0) {
      if (!deps.every((depId) => statusOf(depId) === "passed")) {
        continue;
      }
    } else if (node.joinGate) {
      // An explicit joinGate with no dependsOn acts as a barrier over all
      // preceding/non-dependent tasks in the plan.
      const descendants = collectTransitiveDependentSet(plan.nodes, node.id);
      const barrierReady = plan.nodes.every((other) => {
        if (other.id === node.id || descendants.has(other.id)) return true;
        return statusOf(other.id) === "passed";
      });
      if (!barrierReady) {
        continue;
      }
    }

    ready.push(node);
  }

  return ready;
}

export function getTransitiveDependents(
  nodes: DagTaskNode[],
  failedTaskId: string
): string[] {
  const nodeIds = new Set(nodes.map((n) => n.id));
  if (!nodeIds.has(failedTaskId)) {
    return [];
  }

  const dependentsById = new Map<string, string[]>();
  for (const node of nodes) {
    for (const dep of node.dependsOn ?? []) {
      if (!nodeIds.has(dep)) continue;
      const list = dependentsById.get(dep);
      if (list) {
        list.push(node.id);
      } else {
        dependentsById.set(dep, [node.id]);
      }
    }
  }

  const visited = new Set<string>([failedTaskId]);
  const result: string[] = [];
  const queue: string[] = [failedTaskId];
  let head = 0;

  while (head < queue.length) {
    const cur = queue[head++]!;
    for (const next of dependentsById.get(cur) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        result.push(next);
        queue.push(next);
      }
    }
  }

  return result;
}

export function annotateDagCriticalPath(
  nodes: DagTaskNode[],
  durationsMs?: Record<string, number>
): CriticalPathAnalysis {
  if (nodes.length === 0) {
    return {
      criticalPathIds: [],
      totalEstimatedMs: 0,
      slackById: {},
    };
  }

  const validation = validateDag(nodes);
  if (!validation.valid) {
    throw new Error(`Cannot compute critical path for invalid DAG: ${validation.errors.join("; ")}`);
  }

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const dependentsById = new Map<string, string[]>();
  for (const id of validation.topoOrder) {
    dependentsById.set(id, []);
  }
  for (const id of validation.topoOrder) {
    const node = nodeById.get(id)!;
    for (const dep of new Set(node.dependsOn ?? [])) {
      dependentsById.get(dep)!.push(id);
    }
  }

  const durationOf = (id: string): number => {
    const raw = durationsMs?.[id] ?? nodeById.get(id)?.estimatedDurationMs ?? 0;
    return Number.isFinite(raw) && raw > 0 ? raw : 0;
  };

  const earliestStart = new Map<string, number>();
  const earliestFinish = new Map<string, number>();
  const hopDepth = new Map<string, number>();
  const pred = new Map<string, string | null>();

  for (const id of validation.topoOrder) {
    const deps = [...new Set(nodeById.get(id)!.dependsOn ?? [])];
    let bestStart = 0;
    let bestHop = 0;
    let bestPred: string | null = null;

    for (const dep of deps) {
      const ef = earliestFinish.get(dep) ?? 0;
      const hd = hopDepth.get(dep) ?? 1;
      if (ef > bestStart || (ef === bestStart && hd > bestHop)) {
        bestStart = ef;
        bestHop = hd;
        bestPred = dep;
      }
    }

    const dur = durationOf(id);
    earliestStart.set(id, bestStart);
    earliestFinish.set(id, bestStart + dur);
    hopDepth.set(id, bestHop + 1);
    pred.set(id, bestPred);
  }

  let totalEstimatedMs = 0;
  let endNodeId: string | null = null;
  let endHop = -1;
  for (const id of validation.topoOrder) {
    const ef = earliestFinish.get(id) ?? 0;
    const hd = hopDepth.get(id) ?? 0;
    if (ef > totalEstimatedMs || (ef === totalEstimatedMs && hd > endHop)) {
      totalEstimatedMs = ef;
      endHop = hd;
      endNodeId = id;
    }
  }

  const latestStart = new Map<string, number>();
  const latestFinish = new Map<string, number>();
  const slackById: Record<string, number> = {};

  for (let i = validation.topoOrder.length - 1; i >= 0; i--) {
    const id = validation.topoOrder[i]!;
    const deps = dependentsById.get(id) ?? [];
    const lf =
      deps.length === 0
        ? totalEstimatedMs
        : Math.min(...deps.map((d) => latestStart.get(d)!));
    const ls = lf - durationOf(id);
    latestFinish.set(id, lf);
    latestStart.set(id, ls);
    slackById[id] = ls - (earliestStart.get(id) ?? 0);
  }

  const criticalPathIds: string[] = [];
  let cur: string | null = endNodeId;
  while (cur !== null) {
    criticalPathIds.push(cur);
    cur = pred.get(cur) ?? null;
  }
  criticalPathIds.reverse();

  return {
    criticalPathIds,
    totalEstimatedMs,
    slackById,
  };
}
