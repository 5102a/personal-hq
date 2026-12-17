import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { opaqueRef } from "../compositions/definition.js";
import { FlowError } from "../compositions/types.js";
import { assertNoSecretLeak } from "../decision/protocols.js";
import { writeJsonAtomic } from "../engine/gate.js";
import { claim, digest } from "../state/actions.js";
import { validDecisionExpiry } from "./approvals.js";

const stages = ["development", "merge", "release"] as const;
export type CheckpointStage = typeof stages[number];

interface ProjectScope {
  factoryId: string;
  projectId: string;
}

export interface CheckpointScope extends ProjectScope {
  requirementId: string;
  cycleId: string;
}

interface Binding extends CheckpointScope {
  stage: CheckpointStage;
  requestId: string;
  subjectDigest: string;
}

export interface CheckpointDecision extends Binding {
  source: "human";
  decision: "approved" | "rejected";
  actorId: string;
  evidenceRef: string;
  expiresAt: string;
}

export interface CheckpointRecord extends Binding {
  /** Only used to match a completed side effect; never sufficient to authorize a new action. */
  effect?: { targetDigest: string; evidenceExpiresAt?: string };
  status: "pending" | "approved" | "rejected" | "expired" | "invalidated" | "completed";
  summary: string;
  requestedAt: string;
  expiresAt?: string;
  decision?: CheckpointDecision;
  decidedAt?: string;
  completedAt?: string;
  completionDigest?: string;
  invalidatedAt?: string;
}

export interface CheckpointState extends CheckpointScope {
  revision: number;
  interventionCount: number;
  current: Partial<Record<CheckpointStage, CheckpointRecord>>;
  history: CheckpointRecord[];
}

function invalid(): never {
  throw new FlowError("INVALID_CHECKPOINT", "Invalid checkpoint scope, request or human decision.");
}

function conflict(): never {
  throw new FlowError("CHECKPOINT_CONFLICT", "Recheck the current checkpoint, prerequisites and expiry.");
}

function directory(runsDir: string, { factoryId, projectId }: ProjectScope) {
  if (!opaqueRef(factoryId) || !opaqueRef(projectId)) invalid();
  return path.join(runsDir, ".checkpoints", digest([factoryId, projectId]));
}

function filename({ requirementId, cycleId }: CheckpointScope) {
  if (!opaqueRef(requirementId) || !opaqueRef(cycleId)) invalid();
  return digest([requirementId, cycleId]) + ".json";
}

function live(value: string) {
  // Date.parse also accepts midnight as 24:00 and normalizes some invalid calendar dates.
  return validDecisionExpiry(value) && /T(?:[01]\d|2[0-3]):/.test(value);
}

function record(state: CheckpointState, row: CheckpointRecord) {
  if (row.status === "invalidated") delete state.current[row.stage];
  else state.current[row.stage] = row;
  state.history.push(row);
  state.revision++;
  if (row.status === "approved" || row.status === "rejected") state.interventionCount++;
}

function clearFrom(state: CheckpointState, stage: CheckpointStage) {
  if (!stages.includes(stage)) invalid();
  const invalidatedAt = new Date().toISOString();
  for (const key of stages.slice(stages.indexOf(stage))) {
    const row = state.current[key];
    if (row) record(state, { ...row, status: "invalidated", invalidatedAt });
  }
}

function checkOrder(state: CheckpointState, stage: CheckpointStage) {
  if (!stages.includes(stage)) invalid();
  if (stages.slice(0, stages.indexOf(stage)).some(key => state.current[key]?.status !== "completed")) conflict();
}

function load(file: string, project: ProjectScope): CheckpointState {
  try {
    if (!fs.lstatSync(file).isFile()) invalid();
    const { checksum, ...data } = JSON.parse(fs.readFileSync(file, "utf8"));
    const state: CheckpointState = data;
    if (digest(state) !== checksum || state.factoryId !== project.factoryId || state.projectId !== project.projectId ||
        filename(state) !== path.basename(file) || !Array.isArray(state.history) || state.revision !== state.history.length) invalid();
    for (const key of stages) {
      const row = state.current[key];
      if (!row || (row.status !== "pending" && row.status !== "approved")) continue;
      if (row.expiresAt && !live(row.expiresAt) || row.status === "approved" && !live(row.decision!.expiresAt) ||
          row.effect?.evidenceExpiresAt && !live(row.effect.evidenceExpiresAt)) {
        record(state, { ...row, status: "expired" });
      }
    }
    return state;
  } catch {
    throw new FlowError("INVALID_CHECKPOINT_STATE", "Checkpoint state failed integrity verification.");
  }
}

export function listCheckpointStates(runsDir: string, scope: ProjectScope): CheckpointState[] {
  const dir = directory(runsDir, scope);
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isDirectory()) invalid();
  return fs.readdirSync(dir).sort().filter(name => name.endsWith(".json")).map(name => load(path.join(dir, name), scope));
}

const pause = new Int32Array(new SharedArrayBuffer(4));
function lock(file: string) {
  const deadline = performance.now() + 1_000;
  for (;;) {
    try {
      return claim(file);
    } catch (err) {
      if (!["EEXIST", "ENOENT"].includes((err as NodeJS.ErrnoException).code ?? "") &&
          (err as Error).message !== "Target already in use") throw err;
      if (performance.now() >= deadline) conflict();
      Atomics.wait(pause, 0, 0, 5);
    }
  }
}

export class CheckpointStore {
  private readonly scope: CheckpointScope;
  private readonly file: string;

  constructor(runsDir: string, { factoryId, projectId, requirementId, cycleId }: CheckpointScope) {
    this.scope = { factoryId, projectId, requirementId, cycleId };
    this.file = path.join(directory(runsDir, this.scope), filename(this.scope));
  }

  read(): CheckpointState {
    if (!fs.lstatSync(this.file, { throwIfNoEntry: false })) {
      return { ...this.scope, revision: 0, interventionCount: 0, current: {}, history: [] };
    }
    return load(this.file, this.scope);
  }

  private update(change: (state: CheckpointState) => void) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const release = lock(this.file + ".lock");
    try {
      const state = this.read();
      const revision = state.revision;
      change(state);
      if (state.revision !== revision) writeJsonAtomic(this.file, { ...state, checksum: digest(state) });
      return state;
    } finally {
      release();
    }
  }

  request(stage: CheckpointStage, subjectDigest: string, summary: string, expiresAt?: string, expectedRevision?: number,
    effect?: CheckpointRecord["effect"]) {
    if (!stages.includes(stage) || typeof subjectDigest !== "string" || !/^[a-f0-9]{64}$/.test(subjectDigest) ||
        typeof summary !== "string" || !summary.trim() || summary.length > 1024 ||
        /[\x00-\x08\x0b-\x1f]|(?:password|token|authorization|secret|cookie|api[_-]?key)\s*[:=]|\bbearer\s|github_pat_|gh[pousr]_|xox[baprs]-/i.test(summary)) invalid();
    assertNoSecretLeak(summary);
    return this.update(state => {
      checkOrder(state, stage);
      const current = state.current[stage];
      if (current?.subjectDigest === subjectDigest) {
        if (current.summary !== summary || current.expiresAt !== expiresAt || !isDeepStrictEqual(effect, current.effect)) conflict();
        return;
      }
      if (expectedRevision !== undefined && state.revision !== expectedRevision) conflict();
      if (expiresAt !== undefined && !live(expiresAt)) invalid();
      if (effect && (stage === "development" || !/^[a-f0-9]{64}$/.test(effect.targetDigest) ||
          effect.evidenceExpiresAt !== undefined && !live(effect.evidenceExpiresAt))) invalid();
      clearFrom(state, stage);
      record(state, {
        ...this.scope, stage, subjectDigest, summary, requestId: randomUUID(),
        status: "pending", requestedAt: new Date().toISOString(), ...(expiresAt ? { expiresAt } : {}),
        ...(effect && { effect }),
      });
    });
  }

  decide(input: CheckpointDecision) {
    const decision = structuredClone(input);
    const keys = ["factoryId", "projectId", "requirementId", "cycleId", "stage", "requestId", "subjectDigest"] as const;
    if (!decision || decision.source !== "human" || !["approved", "rejected"].includes(decision.decision) ||
        !opaqueRef(decision.actorId) || !opaqueRef(decision.evidenceRef) ||
        /^(?:model|agent|system|bot|automatic|unknown)$/i.test(decision.actorId) ||
        Object.keys(decision).some(k => ![...keys, "source", "decision", "actorId", "evidenceRef", "expiresAt"].includes(k))) invalid();
    return this.update(state => {
      checkOrder(state, decision.stage);
      const row = state.current[decision.stage];
      if (!row || keys.some(key => row[key] !== decision[key])) conflict();
      if (row.status !== "expired" && isDeepStrictEqual(row.decision, decision)) return;
      if (row.status !== "pending" || !live(decision.expiresAt) ||
          row.expiresAt && Date.parse(decision.expiresAt) > Date.parse(row.expiresAt) ||
          state.history.some(item => item.decision?.evidenceRef === decision.evidenceRef)) conflict();
      record(state, { ...row, status: decision.decision, decision, decidedAt: new Date().toISOString() });
    });
  }

  complete(stage: CheckpointStage, requestId: string, subjectDigest: string,
    evidence?: { digest: string; executedAt: string }) {
    return this.update(state => {
      checkOrder(state, stage);
      const row = state.current[stage];
      if (!row || row.requestId !== requestId || row.subjectDigest !== subjectDigest ||
          row.decision?.decision !== "approved" || !row.decidedAt) conflict();
      const now = Date.now();
      if (evidence !== undefined) {
        if (!evidence || typeof evidence.digest !== "string" || !/^[a-f0-9]{64}$/.test(evidence.digest) ||
            typeof evidence.executedAt !== "string" ||
            !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(evidence.executedAt)) invalid();
        const at = Date.parse(evidence.executedAt);
        const day = evidence.executedAt.slice(0, 10);
        if (!Number.isFinite(at) || !new Date(day + "T00:00:00Z").toISOString().startsWith(day)) invalid();
        if (!(at >= Date.parse(row.decidedAt) && at <= now && at < Date.parse(row.decision.expiresAt) &&
            (row.effect?.evidenceExpiresAt === undefined || at < Date.parse(row.effect.evidenceExpiresAt)) &&
            (row.expiresAt === undefined || at < Date.parse(row.expiresAt)))) conflict();
      }
      if (row.effect && !evidence) conflict();
      if (row.status === "completed") {
        if (row.completionDigest !== evidence?.digest) conflict();
        return;
      }
      // Late evidence can settle an already executed action, never renew the authorization.
      if (row.status !== "approved" && !(evidence && row.status === "expired")) conflict();
      record(state, { ...row, status: "completed", completedAt: new Date(now).toISOString(),
        ...(evidence && { completionDigest: evidence.digest }) });
    });
  }

  invalidate(stage: CheckpointStage, expectedRequestId?: string) {
    return this.update(state => {
      if (expectedRequestId !== undefined && state.current[stage]?.requestId !== expectedRequestId) conflict();
      clearFrom(state, stage);
    });
  }
}
