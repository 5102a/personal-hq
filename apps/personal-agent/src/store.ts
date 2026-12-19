import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { PaScope } from "../../software-factory/dist/src/pa/protocol.js";

type Goal = { id: string; title: string; acceptance: string; priority: number };
type Decision = { id: string; goalId: string; sourceRef: string; summary: string };
export type SfLink = {
  system: "sf"; scope: PaScope; profileDigest?: string; requirementId: string; revision: number;
  intent: Record<string, unknown>; idempotencyKey: string;
  cursor?: { seq: number; token: string }; cancelKey?: string;
};
export type AdLink = { system: "ad"; agentId: string; taskId: string; peer: string };
export type LocalLink = {
  system: "acp" | "aap"; operationId: string; planDigest: string; cancellation?: true;
  receipt?: import("./adapter.ts").Outcome;
};
export type Task = {
  id: string; goalId: string; title: string; owner: string; dependsOn: string[];
  version: number; status: string; delegation?: SfLink | AdLink | LocalLink;
  evidence: unknown[]; exception?: string; observedAt?: string;
};
type Observation = Partial<Pick<Task, "status" | "delegation" | "exception" | "evidence" | "observedAt">>;
type Lease = { id: string; epoch: number; token: string };
type LeaseInfo = { epoch: number; holder: string; expiresAt: number };
type LeaseProof = { id: string; epoch: number; digest: string };
type Kind = "goal" | "task" | "decision";

export function check(ok: unknown, reason = "invalid_input"): asserts ok {
  if (!ok) throw new Error(reason);
}
export function fields(input: unknown, keys: string[]): asserts input is Record<string, unknown> {
  check(input && typeof input === "object" && !Array.isArray(input));
  check(Object.keys(input).every(k => keys.includes(k)));
}
export function text(value: unknown): string {
  check(typeof value === "string" && value.trim() && value.length <= 8192);
  return value;
}
export function key(value: unknown): string {
  const id = text(value);
  check(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(id));
  return id;
}

function tokenDigest(token: string) {
  check(typeof token === "string" && /^[!-~]{32,8192}$/.test(token), "lease_invalid");
  return createHash("sha256").update(token).digest("hex");
}

// Only the latest observation is actionable. History preserves prior decisions and proof.
export class Store {
  private db: DatabaseSync;
  readonly projectsFile: string;
  readonly #lease?: LeaseProof;

  constructor(home: string, lease?: Lease) {
    if (lease !== undefined) {
      check(lease && Number.isSafeInteger(lease.epoch) && lease.epoch > 0, "lease_invalid");
      this.#lease = { id: key(lease.id), epoch: lease.epoch, digest: tokenDigest(lease.token) };
    }
    check(isAbsolute(home), "absolute_home_required");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    this.projectsFile = join(home, "software-projects", "projects.local.json");
    this.db = new DatabaseSync(join(home, "pa.local.sqlite"), { timeout: 5000 });
    try {
      this.db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL");
      this.transaction(() => {
        const version = this.db.prepare("PRAGMA user_version").get()!.user_version;
        check(version === 0 || version === 1 || version === 2, "unsupported_database");
        if (!version) this.db.exec(`
          CREATE TABLE records(kind TEXT, id TEXT, original TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind,id));
          CREATE TABLE history(seq INTEGER PRIMARY KEY, kind TEXT, id TEXT, action TEXT,
            at TEXT NOT NULL, data TEXT NOT NULL);
        `);
        if (version !== 2) this.db.exec(`
          -- Also invalidates four-value writes from v1 clients that already have the database open.
          ALTER TABLE records ADD COLUMN lease_epoch INTEGER NOT NULL DEFAULT 0;
          CREATE TABLE leases(task_id TEXT NOT NULL, epoch INTEGER NOT NULL, holder TEXT NOT NULL,
            expires_at INTEGER NOT NULL, digest TEXT NOT NULL UNIQUE, PRIMARY KEY(task_id,epoch));
          PRAGMA user_version=2;
        `);
      });
    } catch (error) { this.close(); throw error; }
  }

  close() { this.db.close(); }

  private transaction<T>(fn: () => T, write = true): T {
    this.db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private row(kind: Kind, id: string) {
    return this.db.prepare("SELECT original,data FROM records WHERE kind=? AND id=?").get(kind, id);
  }

  goal(id: string): Goal {
    check(!this.#lease, "lease_invalid");
    const row = this.row("goal", key(id));
    check(row, "unknown_goal");
    return JSON.parse(String(row.data));
  }

  task(id: string): Task {
    const row = this.row("task", key(id));
    check(row, "unknown_task");
    return JSON.parse(String(row.data));
  }

  private currentLease(id: string) {
    const row = this.db.prepare(`
      SELECT r.lease_epoch AS epoch, l.holder, l.expires_at AS expiresAt, l.digest
      FROM records r LEFT JOIN leases l ON l.task_id=r.id AND l.epoch=r.lease_epoch
      WHERE r.kind='task' AND r.id=?
    `).get(key(id));
    check(row, "unknown_task");
    if (row.epoch === 0) return;
    check(row.digest, "lease_invalid");
    return row as LeaseInfo & { digest: string };
  }

  leaseInfo(id: string): LeaseInfo | undefined {
    const row = this.currentLease(id);
    if (row) return { epoch: row.epoch, holder: row.holder, expiresAt: row.expiresAt };
  }

  assertAccess(id: string): void {
    const row = this.currentLease(id);
    if (!this.#lease) {
      check(!row, "lease_required");
      return;
    }
    check(row && this.#lease.id === id && this.#lease.epoch === row.epoch &&
      this.#lease.digest === row.digest, "lease_invalid");
    check(Date.now() < row.expiresAt, "lease_expired");
  }

  // Trusted host only. Keep prior digests so a retired token can never be recycled.
  transfer(id: string, expectedEpoch: number, holder: string, token: string, ttlMs: number): LeaseInfo {
    check(!this.#lease && Number.isSafeInteger(expectedEpoch) && expectedEpoch >= 0 &&
      Number.isSafeInteger(ttlMs) && ttlMs > 0, "lease_invalid");
    key(holder);
    const digest = tokenDigest(token);
    return this.transaction(() => {
      const task = this.task(id);
      check((this.currentLease(id)?.epoch ?? 0) === expectedEpoch, "lease_conflict");
      check(!this.db.prepare("SELECT 1 FROM leases WHERE digest=?").get(digest), "lease_token_reused");
      const epoch = expectedEpoch + 1;
      const expiresAt = Date.now() + ttlMs;
      check(Number.isSafeInteger(expiresAt) && Number.isSafeInteger(epoch), "lease_invalid");
      this.db.prepare("INSERT INTO leases VALUES (?,?,?,?,?)").run(id, epoch, holder, expiresAt, digest);
      this.db.prepare("UPDATE records SET lease_epoch=? WHERE kind='task' AND id=?").run(epoch, id);
      const grant = { epoch, holder, expiresAt };
      this.save("task", { ...task, version: task.version + 1 }, "transfer", grant);
      return grant;
    });
  }

  private save(kind: Kind, value: Goal | Decision | Task, action: string, lease?: LeaseInfo) {
    const data = JSON.stringify(value);
    this.db.prepare("INSERT INTO records(kind,id,original,data) VALUES (?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data")
      .run(kind, value.id, data, data);
    this.db.prepare("INSERT INTO history(kind,id,action,at,data) VALUES (?,?,?,?,?)")
      .run(kind, value.id, action, new Date().toISOString(), lease ? JSON.stringify({ ...value, lease }) : data);
    return value;
  }

  record(input: Record<string, unknown>) {
    check(!this.#lease, "lease_invalid");
    const { op } = input;
    const id = key(input.id);
    return this.transaction(() => {
      let value: Goal | Task | Decision;
      check(op === "goal" || op === "task" || op === "decision");
      if (op === "goal") {
        fields(input, ["op", "id", "title", "priority", "acceptance"]);
        const priority = input.priority ?? 0;
        check(typeof priority === "number" && Number.isSafeInteger(priority));
        value = { id, title: text(input.title), acceptance: text(input.acceptance), priority };
      } else {
        const goalId = key(input.goalId);
        check(this.row("goal", goalId), "unknown_goal");
        if (op === "decision") {
          fields(input, ["op", "id", "goalId", "sourceRef", "summary"]);
          value = { id, goalId, sourceRef: key(input.sourceRef), summary: text(input.summary) };
        } else {
          fields(input, ["op", "id", "goalId", "owner", "title", "dependsOn"]);
          const deps = input.dependsOn ?? [];
          check(Array.isArray(deps) && new Set(deps).size === deps.length);
          // Immutable edges must point to older tasks in this goal.
          const dependsOn = deps.map(key);
          for (const dep of dependsOn) check(dep !== id && this.task(dep).goalId === goalId, "invalid_dependency");
          value = { id, goalId, title: text(input.title), owner: key(input.owner ?? "hq"),
            dependsOn, version: 1, status: "ready", evidence: [] };
        }
      }
      const prior = this.row(op, id);
      if (!prior) return this.save(op, value, "created");
      check(isDeepStrictEqual(JSON.parse(String(prior.original)), value), "id_conflict");
      return JSON.parse(String(prior.data));
    });
  }

  history(after: number) {
    check(Number.isSafeInteger(after) && after >= 0);
    return this.db.prepare("SELECT * FROM history WHERE seq>? ORDER BY seq LIMIT 100").all(after)
      .map(({ seq, kind, id, at, action, data }) => ({ seq, kind, id, at, action, data: JSON.parse(String(data)) }));
  }

  ancestors(task: Task) {
    const found = new Map<string, Task>();
    const queue = [...task.dependsOn];
    for (const id of queue) {
      if (found.has(id)) continue;
      const dependency = this.task(id);
      found.set(id, dependency);
      queue.push(...dependency.dependsOn);
    }
    return [...found.values()];
  }

  update(previous: Task, action: string, patch: Observation, requireReady = false,
    verified?: ReadonlyMap<string, number>): Task {
    return this.transaction(() => {
      fields(patch, ["status", "delegation", "exception", "evidence", "observedAt"]);
      const task = this.task(previous.id);
      this.assertAccess(task.id);
      check(task.version === previous.version, "observation_superseded");
      if (requireReady) {
        check(task.status === "ready" && !task.delegation, "already_bound");
        for (const parent of this.ancestors(task)) {
          check(parent.status === "completed", "dependency_pending");
          if (verified) check(verified.get(parent.id) === parent.version, "observation_superseded");
        }
      }
      const next = { ...task, ...patch, version: task.version + 1 };
      this.save("task", next, action);
      return next;
    });
  }

  brief() {
    return this.transaction(() => {
      const rows = <T>(kind: Kind): T[] => this.db.prepare("SELECT data FROM records WHERE kind=? ORDER BY rowid")
        .all(kind).map(row => JSON.parse(String(row.data)));
      const tasks = rows<Task>("task");
      // Records keep their insertion position. All parents precede their children.
      const completed = new Set<string>();
      for (const t of tasks) {
        if (t.status === "completed" && t.dependsOn.every(id => completed.has(id))) completed.add(t.id);
      }
      const goals = rows<Goal>("goal").sort((a, b) => b.priority - a.priority).map(goal => {
        const children = tasks.filter(t => t.goalId === goal.id);
        const status = children.length && children.every(t => completed.has(t.id)) ? "review" : "open";
        return { ...goal, status };
      });
      return {
        sequence: this.db.prepare("SELECT COALESCE(MAX(seq),0) AS n FROM history").get()!.n,
        goals, decisions: rows<Decision>("decision"),
        tasks: tasks.map(t => ({ ...t, waitingFor: t.dependsOn.filter(id => !completed.has(id)) })),
      };
    }, false);
  }
}
