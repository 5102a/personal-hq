import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "../engine/gate.js";
import { claim, digest } from "../state/actions.js";
import { FlowError, type FlowPlan, type FlowRun, type FlowRunScope, type FlowScope } from "./types.js";

export interface Lease {
  epoch: number;
  pid: number;
  startedAt: number;
  expiresAt: number;
  resourceKey?: string;
}

export interface RecordState {
  run: FlowRun;
  startDigest: string;
  events: Record<string, string>;
  retryInputs: Record<string, string>;
  leases: Record<string, Lease>;
  unconfirmed: Record<string, Lease>;
  activeSince?: number;
  cancelling?: boolean;
}

export function runId(scope: FlowScope, requestId: string): string {
  if (typeof requestId !== "string" || !requestId.trim() || requestId.length > 256) {
    throw new FlowError("INVALID_REQUEST", "A bounded request ID is required.");
  }
  return "flow-" + digest([scope.factoryId, scope.projectId, requestId]);
}

const validId = /^flow-[0-9a-f]{64}$/;
const pause = new Int32Array(new SharedArrayBuffer(4));

function acquire(file: string) {
  const deadline = performance.now() + 500;
  for (;;) {
    try {
      return claim(file);
    } catch (err) {
      if (!["EEXIST", "ENOENT"].includes((err as NodeJS.ErrnoException).code ?? "") &&
          (err as Error).message !== "Target already in use") throw err;
      if (performance.now() >= deadline) throw new FlowError("RUN_BUSY", "Another writer holds the run.");
      Atomics.wait(pause, 0, 0, 5);
    }
  }
}

function missing(): never {
  throw new FlowError("RUN_NOT_FOUND", "Run not found in this scope.");
}

export class FlowStore {
  private dir: string;
  constructor(runsDir: string) {
    this.dir = path.join(runsDir, ".compositions");
  }

  private read(id: string): RecordState | undefined {
    if (typeof id !== "string" || !validId.test(id)) return missing();
    const dir = path.join(this.dir, id);
    const file = path.join(dir, "state.json");
    if (!fs.existsSync(file)) return;
    try {
      const { checksum, ...state } = JSON.parse(fs.readFileSync(file, "utf8"));
      if (digest(state) !== checksum) throw new Error();
      const plan = JSON.parse(fs.readFileSync(path.join(dir, "plan.json"), "utf8")) as FlowPlan;
      const run: FlowRun = state.run;
      if (run.rootRunId !== id || state.frozenDigest !== digest(plan) || typeof run.createdAt !== "string" ||
          run.factoryId !== plan.request.factoryId || run.projectId !== plan.request.projectId ||
          run.nodes.length !== plan.nodes.length ||
          !run.nodes.every((n, i) => n.nodePath === plan.nodes[i]?.nodePath && Array.isArray(n.attempts))) {
        throw new Error();
      }
      run.interventionCount ??= 0;
      run.plan = plan;
      return state;
    } catch {
      throw new FlowError("INVALID_SNAPSHOT", "Run or frozen plan integrity check failed.");
    }
  }

  get(scope: FlowRunScope): RecordState {
    const state = this.read(scope.rootRunId);
    if (!state || state.run.factoryId !== scope.factoryId || state.run.projectId !== scope.projectId) return missing();
    return state;
  }

  list(scope: FlowScope): FlowRun[] {
    return this.listFactory(scope.factoryId).filter(run => run.projectId === scope.projectId);
  }

  listFactory(factoryId: string | undefined): FlowRun[] {
    if (!fs.existsSync(this.dir)) return [];
    const result: FlowRun[] = [];
    for (const id of fs.readdirSync(this.dir).filter(name => validId.test(name))) {
      try {
        const run = this.read(id)?.run;
        if (run && (factoryId === undefined || run.factoryId === factoryId)) result.push(run);
      } catch (err) {
        // A corrupt run cannot be scheduled. Direct lookup still reports its failure.
        if (!(err instanceof FlowError && err.code === "INVALID_SNAPSHOT")) throw err;
      }
    }
    return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  // Callbacks are synchronous. A claim never spans the execution of a leaf.
  write(scope: FlowRunScope, update: (state: RecordState) => void, initial?: RecordState): FlowRun {
    const id = scope.rootRunId;
    if (typeof id !== "string" || !validId.test(id)) return missing();
    const dir = path.join(this.dir, id);
    if (initial) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    else if (!fs.existsSync(path.join(dir, "state.json"))) return missing();
    const unlock = acquire(path.join(dir, "writer.lock"));
    try {
      const existing = this.read(id);
      const state = existing ?? initial;
      if (!state || state.run.factoryId !== scope.factoryId || state.run.projectId !== scope.projectId) return missing();
      const frozenDigest = digest(state.run.plan);
      const before = existing && digest(state);
      update(state);
      if (digest(state.run.plan) !== frozenDigest) throw new FlowError("INVALID_SNAPSHOT", "Plan changed during execution.");
      if (before !== digest(state)) {
        const { plan, ...run } = state.run;
        if (!existing) writeJsonAtomic(path.join(dir, "plan.json"), plan);
        const snapshot = { ...state, run, frozenDigest };
        writeJsonAtomic(path.join(dir, "state.json"), { ...snapshot, checksum: digest(snapshot) });
      }
      return JSON.parse(JSON.stringify(state.run)) as FlowRun;
    } finally {
      unlock();
    }
  }
}
