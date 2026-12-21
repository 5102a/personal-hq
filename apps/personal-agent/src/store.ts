import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { PaScope } from "../../software-factory/dist/src/pa/protocol.js";
import {
  computeGoalDraft,
  computeGoalProposal,
  digestValue,
  goalFieldsEqual,
  goalFieldsOf,
  type GoalDraftResult,
  type GoalFields,
  type GoalProposalPreviewResult,
  type GoalRevision,
} from "./goal-adjustments.ts";
import {
  deriveOperatingView,
  type BusinessArtifact,
  type BusinessBlocker,
  type BusinessDecision,
  type BusinessFocus,
  type BusinessKeyResult,
  type BusinessProject,
  type BusinessSource,
  type BusinessTask,
  type OperatingView,
} from "./business.ts";
import {
  deriveAdjustmentExecution,
  type AdjustmentExecutionView,
  type AdjustmentWriteChannel,
  type DeliveryReceiptRecord,
  type DirectionAdjustmentRecord,
  type ExecutionReceiptRecord,
  type GoalRevisionRecord,
  type OrderUpdateRecord,
  type WriteInterfaceRecord,
} from "./adjustment-execution.ts";
import {
  ARTIFACT_ROOT_DIR,
  deriveDeliveryAcceptance,
  isAcceptanceOrigin,
  isCriterionResult,
  isEvidenceKind,
  isEvidenceStatus,
  isSafeArtifactRef,
  validateAcceptanceReceipt,
  type AcceptanceToolReceiptRecord,
  type DeliverableCriterionRecord,
  type DeliverableRecord,
  type DeliveryAcceptanceView,
} from "./delivery-acceptance.ts";
import {
  deriveOutcomeProgress,
  isOutcomeEvidenceKind,
  isOutcomeRawEvidenceStatus,
  type OutcomeEvidenceRecord,
  type OutcomeItemRecord,
  type OutcomeProgressView,
  type OutcomeVerificationRecord,
  type OutcomeWorkOrderRecord,
} from "./outcome-progress.ts";
import {
  deriveDecisionInbox,
  parseDecisionConsumption,
  parseDecisionExpiry,
  parseDecisionRecord,
  parseDecisionRequest,
  parseDecisionRevocation,
  parseInboxItem,
  parseStrictTimestampMillis,
  type DecisionConsumptionRecord,
  type DecisionExpiryRecord,
  type DecisionInboxView,
  type DecisionRecord,
  type DecisionRequestRecord,
  type DecisionRevocationRecord,
  type InboxItemRecord,
} from "./decision-inbox.ts";

type Decision = BusinessDecision;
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
export type Task = BusinessTask & {
  delegation?: SfLink | AdLink | LocalLink;
};
type Observation = Partial<Pick<Task, "status" | "delegation" | "exception" | "evidence" | "observedAt">>;
type Lease = { id: string; epoch: number; token: string };
type LeaseInfo = { epoch: number; holder: string; expiresAt: number };
type LeaseProof = { id: string; epoch: number; digest: string };
type BusinessRecord =
  | BusinessProject
  | BusinessKeyResult
  | BusinessArtifact
  | BusinessSource
  | BusinessFocus
  | BusinessBlocker;
type AdjustmentEvidenceRecord =
  | DeliveryReceiptRecord
  | OrderUpdateRecord
  | ExecutionReceiptRecord
  | WriteInterfaceRecord;
type AcceptanceRecord =
  | DeliverableRecord
  | DeliverableCriterionRecord
  | AcceptanceToolReceiptRecord;
type OutcomeRecord =
  | OutcomeWorkOrderRecord
  | OutcomeItemRecord
  | OutcomeEvidenceRecord
  | OutcomeVerificationRecord;
type DecisionInboxRecord =
  | DecisionRecord
  | DecisionRevocationRecord
  | DecisionConsumptionRecord
  | DecisionExpiryRecord
  | DecisionRequestRecord
  | InboxItemRecord;
type Kind =
  | "goal"
  | "task"
  | "decision"
  | "project"
  | "keyResult"
  | "artifact"
  | "source"
  | "focusDelivery"
  | "blocker"
  | "deliveryReceipt"
  | "orderUpdate"
  | "executionReceipt"
  | "writeInterface"
  | "deliverable"
  | "deliverableCriterion"
  | "acceptanceToolReceipt"
  | "workOrder"
  | "outcomeItem"
  | "outcomeEvidence"
  | "outcomeVerification"
  | "decisionRecord"
  | "decisionRevocation"
  | "decisionConsumption"
  | "decisionExpiry"
  | "decisionRequest"
  | "inboxItem";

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

function optionalKey(value: unknown): string | undefined {
  return value === undefined || value === null ? undefined : key(value);
}

function optionalText(value: unknown): string | undefined {
  return value === undefined || value === null ? undefined : text(value);
}

function optionalLocator(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  check(typeof value === "string" && value.length > 0 && value.length <= 512, "invalid_input");
  check(value.trim() === value, "invalid_input");
  check(
    /^https?:\/\/\S+$/.test(value) || /^[a-zA-Z0-9][a-zA-Z0-9_./-]*$/.test(value),
    "invalid_input",
  );
  return value;
}

function optionalBool(value: unknown, fallback = false): boolean {
  if (value === undefined || value === null) return fallback;
  check(typeof value === "boolean");
  return value;
}

function parseKeys(value: unknown, reason: string, allowDuplicates = false): string[] {
  if (value === undefined) return [];
  check(Array.isArray(value) && value.length <= 64, reason);
  const keys = value.map(key);
  if (!allowDuplicates) check(new Set(keys).size === keys.length, reason);
  return keys;
}

function parseTextList(value: unknown, reason: string): string[] {
  check(Array.isArray(value) && value.length <= 64, reason);
  return value.map((item) => text(item));
}

function timestamp(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const valueText = text(value);
  check(
    valueText.length <= 64 &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(valueText) &&
      !Number.isNaN(Date.parse(valueText)),
  );
  return valueText;
}

function parseConstraints(value: unknown): string[] {
  if (value === undefined) return [];
  check(Array.isArray(value) && value.length <= 64, "invalid_criteria");
  const result: string[] = [];
  for (const item of value) {
    check(typeof item === "string" && item.trim().length > 0 && item.length <= 2048, "invalid_criteria");
    const normalized = item.replace(/\s+/g, " ").trim();
    check(!result.includes(normalized), "invalid_criteria");
    result.push(normalized);
  }
  return result;
}

function requiredTimestamp(value: unknown): string {
  const parsed = timestamp(value);
  check(parsed !== null);
  return parsed;
}

function optionalPositiveInt(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  check(typeof value === "number" && Number.isSafeInteger(value) && value >= 1);
  return value;
}

function parseGoalFieldsInput(value: unknown): GoalFields {
  check(value && typeof value === "object" && !Array.isArray(value));
  const map = value as Record<string, unknown>;
  check(
    Object.keys(map).every((item) =>
      ["title", "owner", "acceptance", "priority", "constraints", "priorityNote"].includes(item),
    ),
  );
  const priority = map.priority;
  check(typeof priority === "number" && Number.isSafeInteger(priority));
  const priorityNote = optionalText(map.priorityNote);
  return {
    title: text(map.title),
    owner: key(map.owner),
    acceptance: text(map.acceptance),
    priority,
    constraints: parseConstraints(map.constraints ?? []),
    ...(priorityNote ? { priorityNote } : {}),
  };
}

function normalizeLegacyGoal(
  id: string,
  raw: Record<string, unknown>,
  recordedAt: string | null,
): GoalRevision {
  const priority =
    typeof raw.priority === "number" && Number.isSafeInteger(raw.priority) ? raw.priority : 0;
  const constraints = Array.isArray(raw.constraints)
    ? [...new Set(
        raw.constraints
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.replace(/\s+/g, " ").trim())
          .filter(Boolean),
      )]
    : [];
  const priorityNote =
    typeof raw.priorityNote === "string" && raw.priorityNote.trim() ? raw.priorityNote : undefined;
  return {
    id,
    revision: 1,
    previousRevision: null,
    title: typeof raw.title === "string" ? raw.title : "",
    owner: typeof raw.owner === "string" && raw.owner.trim() ? raw.owner : "hq",
    acceptance: typeof raw.acceptance === "string" ? raw.acceptance : "",
    priority,
    constraints,
    ...(priorityNote ? { priorityNote } : {}),
    decider: typeof raw.decider === "string" && raw.decider.trim() ? raw.decider : "hq",
    source:
      typeof raw.source === "string" && raw.source.trim() ? raw.source : "legacy_migration",
    recordedAt: typeof raw.recordedAt === "string" ? raw.recordedAt : recordedAt,
  };
}

// Only the latest observation is actionable. History preserves prior decisions and proof.
export class Store {
  private db: DatabaseSync;
  readonly projectsFile: string;
  readonly deliveriesRoot: string;
  readonly #lease?: LeaseProof;

  constructor(home: string, lease?: Lease) {
    if (lease !== undefined) {
      check(lease && Number.isSafeInteger(lease.epoch) && lease.epoch > 0, "lease_invalid");
      this.#lease = { id: key(lease.id), epoch: lease.epoch, digest: tokenDigest(lease.token) };
    }
    check(isAbsolute(home), "absolute_home_required");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    this.projectsFile = join(home, "software-projects", "projects.local.json");
    this.deliveriesRoot = join(home, ARTIFACT_ROOT_DIR);
    this.db = new DatabaseSync(join(home, "pa.local.sqlite"), { timeout: 5000 });
    try {
      this.db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL");
      this.transaction(() => {
        const version = this.db.prepare("PRAGMA user_version").get()!.user_version;
        check(version === 0 || version === 1 || version === 2 || version === 3, "unsupported_database");
        if (!version) this.db.exec(`
          CREATE TABLE records(kind TEXT, id TEXT, original TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind,id));
          CREATE TABLE history(seq INTEGER PRIMARY KEY, kind TEXT, id TEXT, action TEXT,
            at TEXT NOT NULL, data TEXT NOT NULL);
        `);
        if (version < 2) this.db.exec(`
          -- Also invalidates four-value writes from v1 clients that already have the database open.
          ALTER TABLE records ADD COLUMN lease_epoch INTEGER NOT NULL DEFAULT 0;
          CREATE TABLE leases(task_id TEXT NOT NULL, epoch INTEGER NOT NULL, holder TEXT NOT NULL,
            expires_at INTEGER NOT NULL, digest TEXT NOT NULL UNIQUE, PRIMARY KEY(task_id,epoch));
          PRAGMA user_version=2;
        `);
        if (version < 3) {
          this.db.exec(`
            CREATE TABLE goal_revisions(
              goal_id TEXT NOT NULL, revision INTEGER NOT NULL, parent_revision INTEGER,
              data TEXT NOT NULL, PRIMARY KEY(goal_id, revision)
            );
            CREATE TABLE goal_adjustments(
              kind TEXT NOT NULL, goal_id TEXT NOT NULL, idempotency_key TEXT NOT NULL,
              request_digest TEXT NOT NULL, base_revision INTEGER NOT NULL,
              result_revision INTEGER NOT NULL, decider TEXT NOT NULL, created_at TEXT NOT NULL,
              data TEXT NOT NULL, PRIMARY KEY(kind, goal_id, idempotency_key)
            );
          `);
          const goalRows = this.db
            .prepare("SELECT id, data FROM records WHERE kind='goal' ORDER BY rowid")
            .all();
          for (const row of goalRows) {
            const id = String(row.id);
            const raw = JSON.parse(String(row.data)) as Record<string, unknown>;
            const created = this.db
              .prepare(
                "SELECT at FROM history WHERE kind='goal' AND id=? AND action='created' ORDER BY seq LIMIT 1",
              )
              .get(id);
            const recordedAt =
              created && typeof created.at === "string" ? created.at : null;
            const normalized = normalizeLegacyGoal(id, raw, recordedAt);
            const data = JSON.stringify(normalized);
            this.db
              .prepare("UPDATE records SET original=?, data=? WHERE kind='goal' AND id=?")
              .run(data, data, id);
            this.db
              .prepare(
                "INSERT OR REPLACE INTO goal_revisions(goal_id, revision, parent_revision, data) VALUES (?,?,?,?)",
              )
              .run(id, 1, null, data);
          }
          this.db.exec("PRAGMA user_version=3");
        }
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

  private assertDirectionAdjustment(adjustmentId: string, goalId: string): void {
    const rows = this.db
      .prepare("SELECT goal_id, data FROM goal_adjustments WHERE kind='direction_adjustment' ORDER BY rowid")
      .all();
    let found: string | null = null;
    for (const row of rows) {
      const data = JSON.parse(String(row.data)) as Record<string, unknown>;
      if (data.adjustmentId === adjustmentId) {
        found = String(row.goal_id);
        break;
      }
    }
    check(found !== null, "unknown_adjustment");
    check(found === goalId, "goal_mismatch");
  }

  private goalRevision(id: string): GoalRevision {
    const row = this.row("goal", id);
    check(row, "unknown_goal");
    return JSON.parse(String(row.data)) as GoalRevision;
  }

  private goalList(): GoalRevision[] {
    return this.db
      .prepare("SELECT data FROM records WHERE kind='goal' ORDER BY rowid")
      .all()
      .map((row) => JSON.parse(String(row.data)) as GoalRevision);
  }

  private goalTasks(goalId: string): Task[] {
    return this.db
      .prepare("SELECT data FROM records WHERE kind='task' ORDER BY rowid")
      .all()
      .map((row) => JSON.parse(String(row.data)) as Task)
      .filter((task) => task.goalId === goalId);
  }

  private insertGoalAdjustment(
    kind: string,
    goalId: string,
    idempotencyKey: string,
    requestDigest: string,
    baseRevision: number,
    resultRevision: number,
    decider: string,
    createdAt: string,
    data: unknown,
  ): void {
    this.db
      .prepare(
        `INSERT INTO goal_adjustments(
          kind, goal_id, idempotency_key, request_digest, base_revision,
          result_revision, decider, created_at, data
        ) VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        kind,
        goalId,
        idempotencyKey,
        requestDigest,
        baseRevision,
        resultRevision,
        decider,
        createdAt,
        JSON.stringify(data),
      );
  }

  private replayGoalAdjustment(
    kind: string,
    goalId: string,
    idempotencyKey: string,
    requestDigest: string,
  ): Record<string, unknown> | undefined {
    const existing = this.db
      .prepare(
        "SELECT request_digest, data FROM goal_adjustments WHERE kind=? AND goal_id=? AND idempotency_key=?",
      )
      .get(kind, goalId, idempotencyKey);
    if (!existing) return undefined;
    check(String(existing.request_digest) === requestDigest, "idempotency_conflict");
    return { ...(JSON.parse(String(existing.data)) as Record<string, unknown>), replayed: true };
  }

  goal(id: string): GoalRevision {
    check(!this.#lease, "lease_invalid");
    return this.goalRevision(key(id));
  }

  goalWorkspace() {
    check(!this.#lease, "lease_invalid");
    return this.transaction(() => {
      const goals = this.goalList();
      return {
        goals: goals.map((goal) => ({
          ...goal,
          revisions: this.db
            .prepare("SELECT data FROM goal_revisions WHERE goal_id=? ORDER BY revision")
            .all(goal.id)
            .map((row) => JSON.parse(String(row.data)) as GoalRevision),
          adjustments: this.db
            .prepare(
              `SELECT kind, goal_id, base_revision, result_revision, decider, created_at, data
               FROM goal_adjustments WHERE goal_id=? ORDER BY rowid`,
            )
            .all(goal.id)
            .map((row) => ({
              kind: String(row.kind),
              goalId: String(row.goal_id),
              baseRevision: Number(row.base_revision),
              resultRevision: Number(row.result_revision),
              decider: String(row.decider),
              createdAt: String(row.created_at),
              result: JSON.parse(String(row.data)) as Record<string, unknown>,
            })),
        })),
      };
    }, false);
  }

  goalDraft(textInput: unknown, deciderInput: unknown = "user", goalIdInput?: unknown): GoalDraftResult {
    check(!this.#lease, "lease_invalid");
    const draftText = text(textInput);
    const decider = key(deciderInput ?? "user");
    const goalId = optionalKey(goalIdInput);
    return this.transaction(
      () =>
        computeGoalDraft(this.goalList(), {
          text: draftText,
          decider,
          ...(goalId ? { goalId } : {}),
        }),
      false,
    );
  }

  goalReviseConfirm(input: {
    goalId: unknown;
    text: unknown;
    decider: unknown;
    idempotencyKey: unknown;
    confirmDigest: unknown;
  }) {
    check(!this.#lease, "lease_invalid");
    const goalId = key(input.goalId);
    const draftText = text(input.text);
    const decider = key(input.decider);
    const idempotencyKey = key(input.idempotencyKey);
    check(
      typeof input.confirmDigest === "string" && /^[a-f0-9]{64}$/.test(input.confirmDigest),
      "proposal_mismatch",
    );
    const confirmDigest = input.confirmDigest;
    const requestDigest = digestValue(["goal_revision", goalId, draftText, decider, confirmDigest]);
    return this.transaction(() => {
      const current = this.goalRevision(goalId);
      const replayed = this.replayGoalAdjustment(
        "goal_revision",
        goalId,
        idempotencyKey,
        requestDigest,
      );
      if (replayed) return replayed;
      const draft = computeGoalDraft([current], { text: draftText, decider, goalId });
      check(draft.kind === "draft" && draft.confirmDigest === confirmDigest, "proposal_mismatch");
      const adjustmentId = `adj-${digestValue(["goal_revision", goalId, idempotencyKey]).slice(0, 16)}`;
      const createdAt = new Date().toISOString();
      if (draft.noChange) {
        const stored = {
          kind: "unchanged",
          goalId,
          revision: current.revision,
          previousRevision: current.revision,
          adjustmentId,
          decider,
          source: "natural_language_draft",
          recordedAt: createdAt,
          diff: draft.diff,
          diffLines: draft.diffLines,
        };
        this.insertGoalAdjustment(
          "goal_revision",
          goalId,
          idempotencyKey,
          requestDigest,
          current.revision,
          current.revision,
          decider,
          createdAt,
          stored,
        );
        return { ...stored, replayed: false };
      }
      const next: GoalRevision = {
        id: goalId,
        revision: current.revision + 1,
        previousRevision: current.revision,
        title: draft.draft.title,
        owner: draft.draft.owner,
        acceptance: draft.draft.acceptance,
        priority: draft.draft.priority,
        constraints: [...draft.draft.constraints],
        ...(draft.draft.priorityNote ? { priorityNote: draft.draft.priorityNote } : {}),
        decider,
        source: "natural_language_draft",
        recordedAt: createdAt,
      };
      this.db
        .prepare(
          "INSERT INTO goal_revisions(goal_id, revision, parent_revision, data) VALUES (?,?,?,?)",
        )
        .run(goalId, next.revision, current.revision, JSON.stringify(next));
      this.save("goal", next, "revised", undefined, createdAt);
      const stored = {
        kind: "revised",
        goalId,
        revision: next.revision,
        previousRevision: current.revision,
        adjustmentId,
        decider,
        source: next.source,
        recordedAt: createdAt,
        diff: draft.diff,
        diffLines: draft.diffLines,
        revisionData: next,
        draft: draft.draft,
      };
      this.insertGoalAdjustment(
        "goal_revision",
        goalId,
        idempotencyKey,
        requestDigest,
        current.revision,
        next.revision,
        decider,
        createdAt,
        stored,
      );
      return { ...stored, replayed: false };
    });
  }

  goalProposalPreview(input: {
    goalId: unknown;
    text: unknown;
    decider: unknown;
    proposalId?: unknown;
    acceptanceChange?: unknown;
  }): GoalProposalPreviewResult {
    check(!this.#lease, "lease_invalid");
    const goalId = key(input.goalId);
    const proposalText = text(input.text);
    const decider = key(input.decider);
    const proposalId = optionalKey(input.proposalId);
    const acceptanceChange = optionalText(input.acceptanceChange);
    return this.transaction(() => {
      const goal = this.goalRevision(goalId);
      const tasks = this.goalTasks(goalId).map((task) => ({
        id: task.id,
        title: task.title,
        status: task.status,
      }));
      return computeGoalProposal(goal, tasks, {
        text: proposalText,
        decider,
        ...(proposalId ? { proposalId } : {}),
        ...(acceptanceChange !== undefined ? { acceptanceChange } : {}),
      });
    }, false);
  }

  goalProposalConfirm(input: {
    goalId: unknown;
    text: unknown;
    decider: unknown;
    idempotencyKey: unknown;
    confirmDigest: unknown;
    proposalId?: unknown;
    acceptanceChange?: unknown;
  }) {
    check(!this.#lease, "lease_invalid");
    const goalId = key(input.goalId);
    const proposalText = text(input.text);
    const decider = key(input.decider);
    const idempotencyKey = key(input.idempotencyKey);
    check(
      typeof input.confirmDigest === "string" && /^[a-f0-9]{64}$/.test(input.confirmDigest),
      "proposal_mismatch",
    );
    const confirmDigest = input.confirmDigest;
    const proposalId = optionalKey(input.proposalId);
    const acceptanceChange = optionalText(input.acceptanceChange);
    const requestDigest = digestValue([
      "direction_adjustment",
      goalId,
      proposalText,
      decider,
      proposalId ?? null,
      acceptanceChange ?? null,
      confirmDigest,
    ]);
    return this.transaction(() => {
      const current = this.goalRevision(goalId);
      const replayed = this.replayGoalAdjustment(
        "direction_adjustment",
        goalId,
        idempotencyKey,
        requestDigest,
      );
      if (replayed) return replayed;
      const tasks = this.goalTasks(goalId).map((task) => ({
        id: task.id,
        title: task.title,
        status: task.status,
      }));
      const preview = computeGoalProposal(current, tasks, {
        text: proposalText,
        decider,
        ...(proposalId ? { proposalId } : {}),
        ...(acceptanceChange !== undefined ? { acceptanceChange } : {}),
      });
      check(
        preview.kind === "preview" && preview.confirmDigest === confirmDigest,
        "proposal_mismatch",
      );
      const adjustmentId = `adj-${digestValue(["direction_adjustment", goalId, idempotencyKey]).slice(0, 16)}`;
      const createdAt = new Date().toISOString();
      const baseRecord = {
        adjustmentId,
        proposalId: preview.proposalId,
        goalId,
        baseRevision: current.revision,
        decider,
        decidedAt: createdAt,
        recorded: ["具体影响", `决定人 ${decider}`, "确认时间"],
        affected: preview.affected,
        unaffected: preview.unaffected,
        continue: preview.continue,
        pause: preview.pause,
        keepOriginalOrder: preview.keepOriginalOrder,
        resumeCondition: preview.resumeCondition,
        preserved: preview.preserved,
        acceptanceChange: preview.acceptanceChange,
        originalAcceptanceRef: preview.preserved.originalAcceptanceRef,
        onBack: preview.onBack,
      };
      if (preview.noChange) {
        const stored = {
          kind: "unchanged",
          ...baseRecord,
          resultRevision: current.revision,
          previousRevision: current.revision,
          revision: current,
        };
        this.insertGoalAdjustment(
          "direction_adjustment",
          goalId,
          idempotencyKey,
          requestDigest,
          current.revision,
          current.revision,
          decider,
          createdAt,
          stored,
        );
        return { ...stored, replayed: false };
      }
      const next: GoalRevision = {
        id: goalId,
        revision: current.revision + 1,
        previousRevision: current.revision,
        title: preview.proposed.title,
        owner: preview.proposed.owner,
        acceptance: preview.proposed.acceptance,
        priority: preview.proposed.priority,
        constraints: [...preview.proposed.constraints],
        ...(preview.proposed.priorityNote ? { priorityNote: preview.proposed.priorityNote } : {}),
        decider,
        source: "direction_adjustment",
        recordedAt: createdAt,
      };
      this.db
        .prepare(
          "INSERT INTO goal_revisions(goal_id, revision, parent_revision, data) VALUES (?,?,?,?)",
        )
        .run(goalId, next.revision, current.revision, JSON.stringify(next));
      this.save("goal", next, "direction_adjusted", undefined, createdAt);
      const stored = {
        kind: "recorded",
        ...baseRecord,
        resultRevision: next.revision,
        previousRevision: current.revision,
        revision: next,
      };
      this.insertGoalAdjustment(
        "direction_adjustment",
        goalId,
        idempotencyKey,
        requestDigest,
        current.revision,
        next.revision,
        decider,
        createdAt,
        stored,
      );
      return { ...stored, replayed: false };
    });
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

  private save(
    kind: Kind,
    value:
      | GoalRevision
      | Decision
      | Task
      | BusinessRecord
      | AdjustmentEvidenceRecord
      | AcceptanceRecord
      | OutcomeRecord
      | DecisionInboxRecord,
    action: string,
    lease?: LeaseInfo,
    at = new Date().toISOString(),
  ) {
    const data = JSON.stringify(value);
    this.db.prepare("INSERT INTO records(kind,id,original,data) VALUES (?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data")
      .run(kind, value.id, data, data);
    this.db.prepare("INSERT INTO history(kind,id,action,at,data) VALUES (?,?,?,?,?)")
      .run(kind, value.id, action, at, lease ? JSON.stringify({ ...value, lease }) : data);
    return value;
  }

  record(input: Record<string, unknown>) {
    check(!this.#lease, "lease_invalid");
    const { op } = input;
    const id = key(input.id);
    return this.transaction(() => {
      const decisionRecordRow = (decisionId: string): DecisionRecord | null => {
        const row = this.row("decisionRecord", decisionId);
        return row ? (JSON.parse(String(row.data)) as DecisionRecord) : null;
      };
      const hasDecisionStateEvent = (decisionId: string): boolean => {
        for (const kind of ["decisionRevocation", "decisionConsumption", "decisionExpiry"] as const) {
          const existing = this.db.prepare("SELECT data FROM records WHERE kind=?").all(kind);
          for (const row of existing) {
            const data = JSON.parse(String(row.data)) as { decisionId?: unknown };
            if (data.decisionId === decisionId) return true;
          }
        }
        return false;
      };
      if (op === "goal") {
        fields(input, ["op", "id", "title", "priority", "acceptance", "owner", "constraints", "decider"]);
        const priority = input.priority ?? 0;
        check(typeof priority === "number" && Number.isSafeInteger(priority));
        const owner = input.owner === undefined ? "hq" : key(input.owner);
        const constraints = parseConstraints(input.constraints);
        const decider = input.decider === undefined ? "hq" : key(input.decider);
        const initial: GoalRevision = {
          id,
          revision: 1,
          previousRevision: null,
          title: text(input.title),
          owner,
          acceptance: text(input.acceptance),
          priority,
          constraints,
          decider,
          source: "goal_record",
          recordedAt: new Date().toISOString(),
        };
        const priorGoal = this.row("goal", id);
        if (!priorGoal) {
          this.save("goal", initial, "created", undefined, initial.recordedAt ?? undefined);
          this.db
            .prepare(
              "INSERT INTO goal_revisions(goal_id, revision, parent_revision, data) VALUES (?,?,?,?)",
            )
            .run(id, 1, null, JSON.stringify(initial));
          return initial;
        }
        const existing = JSON.parse(String(priorGoal.data)) as GoalRevision;
        check(goalFieldsEqual(existing, initial), "id_conflict");
        return existing;
      }

      const saveNew = (
        kind: Kind,
        recordValue:
          | Task
          | Decision
          | BusinessRecord
          | AdjustmentEvidenceRecord
          | AcceptanceRecord
          | OutcomeRecord
          | DecisionInboxRecord,
      ) => {
        const prior = this.row(kind, id);
        if (!prior) return this.save(kind, recordValue, "created");
        check(isDeepStrictEqual(JSON.parse(String(prior.original)), recordValue), "id_conflict");
        return JSON.parse(String(prior.data));
      };

      if (op === "project") {
        fields(input, ["op", "id", "goalId", "title", "owner", "synthetic"]);
        const goalId = key(input.goalId);
        check(this.row("goal", goalId), "unknown_goal");
        return saveNew("project", {
          id,
          goalId,
          title: text(input.title),
          owner: input.owner === undefined ? "hq" : key(input.owner),
          synthetic: optionalBool(input.synthetic),
        });
      }
      if (op === "keyResult") {
        fields(input, ["op", "id", "projectId", "title", "acceptanceItem", "synthetic"]);
        const projectId = key(input.projectId);
        check(this.row("project", projectId), "unknown_project");
        return saveNew("keyResult", {
          id,
          projectId,
          title: text(input.title),
          acceptanceItem: text(input.acceptanceItem),
          synthetic: optionalBool(input.synthetic),
        });
      }
      if (op === "artifact") {
        fields(input, ["op", "id", "taskId", "kind", "referencedBy", "synthetic"]);
        const taskId = key(input.taskId);
        check(this.row("task", taskId), "unknown_task");
        const referencedBy = parseKeys(input.referencedBy, "unknown_task", true);
        for (const referencedTask of referencedBy) {
          check(this.row("task", referencedTask), "unknown_task");
        }
        return saveNew("artifact", {
          id,
          taskId,
          kind: key(input.kind),
          referencedBy,
          synthetic: optionalBool(input.synthetic),
        });
      }
      if (op === "source") {
        fields(input, [
          "op", "id", "label", "kind", "state", "lastCheckedAt", "goalId", "locator", "synthetic",
        ]);
        check(["fresh", "stale", "unreachable"].includes(input.state as string));
        const goalId = optionalKey(input.goalId);
        if (goalId) check(this.row("goal", goalId), "unknown_goal");
        const locator = optionalLocator(input.locator);
        return saveNew("source", {
          id,
          label: text(input.label),
          kind: key(input.kind),
          state: input.state as BusinessSource["state"],
          lastCheckedAt: timestamp(input.lastCheckedAt),
          ...(goalId ? { goalId } : {}),
          ...(locator ? { locator } : {}),
          synthetic: optionalBool(input.synthetic),
        });
      }
      if (op === "focusDelivery") {
        fields(input, [
          "op", "id", "goalId", "taskId", "title", "owner", "progressEvidence",
          "nextStep", "sourceRef", "synthetic",
        ]);
        const goalId = key(input.goalId);
        check(this.row("goal", goalId), "unknown_goal");
        const taskId = optionalKey(input.taskId);
        if (taskId) {
          check(this.task(taskId).goalId === goalId, "invalid_dependency");
        }
        return saveNew("focusDelivery", {
          id,
          goalId,
          ...(taskId ? { taskId } : {}),
          title: text(input.title),
          owner: key(input.owner),
          progressEvidence: parseTextList(input.progressEvidence, "invalid_input"),
          nextStep: text(input.nextStep),
          sourceRef: key(input.sourceRef),
          synthetic: optionalBool(input.synthetic),
        });
      }
      if (op === "blocker") {
        fields(input, [
          "op", "id", "goalId", "title", "blocks", "owner", "sourceRef", "synthetic",
        ]);
        const goalId = key(input.goalId);
        check(this.row("goal", goalId), "unknown_goal");
        const blocks = key(input.blocks);
        check(this.task(blocks).goalId === goalId, "invalid_dependency");
        return saveNew("blocker", {
          id,
          goalId,
          title: text(input.title),
          blocks,
          owner: key(input.owner),
          sourceRef: key(input.sourceRef),
          synthetic: optionalBool(input.synthetic),
        });
      }
      if (op === "deliveryReceipt") {
        fields(input, [
          "op", "id", "adjustmentId", "goalId", "recipient", "deliveredAt",
          "sourceRef", "synthetic",
        ]);
        const adjustmentId = key(input.adjustmentId);
        const goalId = key(input.goalId);
        this.assertDirectionAdjustment(adjustmentId, goalId);
        return saveNew("deliveryReceipt", {
          id,
          adjustmentId,
          goalId,
          recipient: key(input.recipient),
          deliveredAt: requiredTimestamp(input.deliveredAt),
          sourceRef: key(input.sourceRef),
          synthetic: optionalBool(input.synthetic),
        });
      }
      if (op === "orderUpdate") {
        fields(input, [
          "op", "id", "adjustmentId", "goalId", "before", "after", "beforeRevision",
          "afterRevision", "updatedAt", "decider", "sourceRef", "synthetic",
        ]);
        const adjustmentId = key(input.adjustmentId);
        const goalId = key(input.goalId);
        this.assertDirectionAdjustment(adjustmentId, goalId);
        return saveNew("orderUpdate", {
          id,
          adjustmentId,
          goalId,
          before: parseGoalFieldsInput(input.before),
          after: parseGoalFieldsInput(input.after),
          beforeRevision: optionalPositiveInt(input.beforeRevision),
          afterRevision: optionalPositiveInt(input.afterRevision),
          updatedAt: requiredTimestamp(input.updatedAt),
          decider: key(input.decider),
          sourceRef: key(input.sourceRef),
          synthetic: optionalBool(input.synthetic),
        });
      }
      if (op === "executionReceipt") {
        fields(input, [
          "op", "id", "adjustmentId", "goalId", "taskId", "owner", "plan",
          "status", "acceptedAt", "sourceRef", "synthetic",
        ]);
        const adjustmentId = key(input.adjustmentId);
        const goalId = key(input.goalId);
        this.assertDirectionAdjustment(adjustmentId, goalId);
        const taskId = key(input.taskId);
        const task = this.task(taskId);
        check(task.goalId === goalId, "invalid_dependency");
        check(
          input.status === "assigned" || input.status === "accepted" || input.status === "started",
        );
        const status = input.status;
        const acceptedAt = timestamp(input.acceptedAt);
        if (status === "assigned") check(acceptedAt === null);
        else check(acceptedAt !== null);
        return saveNew("executionReceipt", {
          id,
          adjustmentId,
          goalId,
          taskId,
          owner: key(input.owner),
          plan: text(input.plan),
          status,
          acceptedAt,
          sourceRef: key(input.sourceRef),
          synthetic: optionalBool(input.synthetic),
        });
      }
      if (op === "writeInterface") {
        fields(input, [
          "op", "id", "channel", "available", "reason", "checkedAt", "sourceRef", "synthetic",
        ]);
        check(
          input.channel === "delivery" ||
            input.channel === "order_update" ||
            input.channel === "execution",
        );
        check(typeof input.available === "boolean");
        const reason = optionalText(input.reason);
        return saveNew("writeInterface", {
          id,
          channel: input.channel as AdjustmentWriteChannel,
          available: input.available,
          reason: reason ?? null,
          checkedAt: requiredTimestamp(input.checkedAt),
          sourceRef: key(input.sourceRef),
          synthetic: optionalBool(input.synthetic),
        });
      }
      if (op === "deliverable") {
        fields(input, [
          "op", "id", "title", "owner", "goalId", "artifactRef", "artifactKind",
          "artifactSummary", "origin", "devComplete", "offlineTests",
          "realDeviceVerification", "onlyScreenshot", "expectedCriteria", "recordedAt",
        ]);
        const goalId = optionalKey(input.goalId);
        if (goalId) check(this.row("goal", goalId), "unknown_goal");
        check(isSafeArtifactRef(input.artifactRef), "invalid_acceptance");
        const origin = isAcceptanceOrigin(input.origin) ? input.origin : undefined;
        const devComplete = isEvidenceStatus(input.devComplete) ? input.devComplete : undefined;
        const offlineTests = isEvidenceStatus(input.offlineTests) ? input.offlineTests : undefined;
        const realDeviceVerification = isEvidenceStatus(input.realDeviceVerification)
          ? input.realDeviceVerification
          : undefined;
        check(origin !== undefined, "invalid_acceptance");
        check(devComplete !== undefined, "invalid_acceptance");
        check(offlineTests !== undefined, "invalid_acceptance");
        check(realDeviceVerification !== undefined, "invalid_acceptance");
        const expectedCriteria =
          input.expectedCriteria === undefined || input.expectedCriteria === null
            ? []
            : parseTextList(input.expectedCriteria, "invalid_acceptance");
        check(new Set(expectedCriteria).size === expectedCriteria.length, "invalid_acceptance");
        return saveNew("deliverable", {
          id,
          title: text(input.title),
          owner: key(input.owner),
          goalId: goalId ?? null,
          artifactRef: input.artifactRef,
          artifactKind: key(input.artifactKind),
          artifactSummary: text(input.artifactSummary),
          origin,
          devComplete,
          offlineTests,
          realDeviceVerification,
          onlyScreenshot: optionalBool(input.onlyScreenshot),
          expectedCriteria,
          recordedAt: requiredTimestamp(input.recordedAt),
        });
      }
      if (op === "deliverableCriterion") {
        fields(input, [
          "op", "id", "deliverableId", "title", "result", "evidenceKind", "origin",
          "detail", "recordedAt",
        ]);
        const deliverableId = key(input.deliverableId);
        check(this.row("deliverable", deliverableId), "unknown_deliverable");
        check(isCriterionResult(input.result), "invalid_acceptance");
        check(isEvidenceKind(input.evidenceKind), "invalid_acceptance");
        check(isAcceptanceOrigin(input.origin), "invalid_acceptance");
        const detail = optionalText(input.detail);
        return saveNew("deliverableCriterion", {
          id,
          deliverableId,
          title: text(input.title),
          result: input.result,
          evidenceKind: input.evidenceKind,
          origin: input.origin,
          detail: detail ?? null,
          recordedAt: requiredTimestamp(input.recordedAt),
        });
      }
      if (op === "acceptanceToolReceipt") {
        fields(input, ["op", "id", "receipt", "recordedAt"]);
        const validation = validateAcceptanceReceipt(input.receipt);
        check(validation.valid, "invalid_acceptance");
        return saveNew("acceptanceToolReceipt", {
          id,
          receipt: input.receipt,
          recordedAt: requiredTimestamp(input.recordedAt),
        });
      }
      if (op === "workOrder") {
        fields(input, [
          "op", "id", "projectId", "title", "owner", "acceptedAt", "status",
          "changedAt", "synthetic",
        ]);
        check(
          input.status === "open" || input.status === "closed",
          "invalid_acceptance",
        );
        const owner =
          input.owner === undefined || input.owner === null ? null : key(input.owner);
        return saveNew("workOrder", {
          id,
          projectId: key(input.projectId),
          title: text(input.title),
          owner,
          acceptedAt: timestamp(input.acceptedAt),
          status: input.status,
          changedAt: requiredTimestamp(input.changedAt),
          synthetic: optionalBool(input.synthetic),
        });
      }
      if (op === "outcomeItem") {
        fields(input, [
          "op", "id", "workOrderId", "projectId", "title", "requiresRealDevice",
          "changedAt", "synthetic",
        ]);
        const workOrderId = key(input.workOrderId);
        const workOrderRow = this.row("workOrder", workOrderId);
        check(workOrderRow, "invalid_dependency");
        const projectId = key(input.projectId);
        const workOrder = JSON.parse(String(workOrderRow.data)) as OutcomeWorkOrderRecord;
        check(workOrder.projectId === projectId, "invalid_dependency");
        check(typeof input.requiresRealDevice === "boolean", "invalid_acceptance");
        return saveNew("outcomeItem", {
          id,
          workOrderId,
          projectId,
          title: text(input.title),
          requiresRealDevice: input.requiresRealDevice,
          changedAt: requiredTimestamp(input.changedAt),
          synthetic: optionalBool(input.synthetic),
        });
      }
      if (op === "outcomeEvidence") {
        fields(input, [
          "op", "id", "itemId", "kind", "status", "recordedAt", "changedAt", "synthetic",
        ]);
        const itemId = key(input.itemId);
        check(this.row("outcomeItem", itemId), "invalid_dependency");
        check(isOutcomeEvidenceKind(input.kind), "invalid_acceptance");
        check(isOutcomeRawEvidenceStatus(input.status), "invalid_acceptance");
        return saveNew("outcomeEvidence", {
          id,
          itemId,
          kind: input.kind,
          status: input.status,
          recordedAt: requiredTimestamp(input.recordedAt),
          changedAt: requiredTimestamp(input.changedAt),
          synthetic: optionalBool(input.synthetic),
        });
      }
      if (op === "outcomeVerification") {
        fields(input, [
          "op", "id", "itemId", "attempt", "result", "verifiedAt", "synthetic",
        ]);
        const itemId = key(input.itemId);
        check(this.row("outcomeItem", itemId), "invalid_dependency");
        check(
          typeof input.attempt === "number" &&
            Number.isSafeInteger(input.attempt) &&
            input.attempt >= 1,
          "invalid_acceptance",
        );
        check(
          input.result === "passed" || input.result === "failed",
          "invalid_acceptance",
        );
        const attempt = input.attempt;
        const existing = this.db
          .prepare("SELECT data FROM records WHERE kind='outcomeVerification' ORDER BY rowid")
          .all();
        for (const row of existing) {
          const record = JSON.parse(String(row.data)) as OutcomeVerificationRecord;
          check(
            !(record.itemId === itemId && record.attempt === attempt),
            "invalid_acceptance",
          );
        }
        return saveNew("outcomeVerification", {
          id,
          itemId,
          attempt,
          result: input.result,
          verifiedAt: requiredTimestamp(input.verifiedAt),
          synthetic: optionalBool(input.synthetic),
        });
      }
      if (op === "decisionRecord") {
        fields(input, [
          "op", "id", "projectId", "source", "sourceKey", "object", "purpose", "scope",
          "environment", "permissions", "risk", "expiresAt", "conditions", "oneTime",
          "status", "approvalState", "acceptanceState", "createdAt", "updatedAt",
          "revokedAt", "consumedAt", "reason", "synthetic",
        ]);
        const parsed = parseDecisionRecord({
          id,
          projectId: input.projectId,
          source: input.source,
          sourceKey: input.sourceKey,
          object: input.object,
          purpose: input.purpose,
          scope: input.scope,
          environment: input.environment,
          permissions: input.permissions,
          risk: input.risk,
          expiresAt: input.expiresAt,
          conditions: input.conditions,
          oneTime: input.oneTime,
          status: input.status,
          approvalState: input.approvalState,
          acceptanceState: input.acceptanceState,
          createdAt: input.createdAt,
          updatedAt: input.updatedAt,
          revokedAt: input.revokedAt,
          consumedAt: input.consumedAt,
          reason: input.reason,
          synthetic: optionalBool(input.synthetic),
        });
        check(parsed.ok, "invalid_decision");
        return saveNew("decisionRecord", parsed.value);
      }
      if (op === "decisionRevoke") {
        fields(input, ["op", "id", "decisionId", "revokedAt", "reason", "synthetic"]);
        const decisionId = key(input.decisionId);
        const decision = decisionRecordRow(decisionId);
        check(decision, "unknown_decision");
        check(decision.status === "active", "invalid_decision");
        check(!hasDecisionStateEvent(decisionId), "invalid_decision");
        const parsed = parseDecisionRevocation({
          id,
          decisionId,
          revokedAt: input.revokedAt,
          reason: input.reason,
          synthetic: optionalBool(input.synthetic),
        });
        check(parsed.ok, "invalid_decision");
        const revokedMs = parseStrictTimestampMillis(parsed.value.revokedAt);
        const createdMs = parseStrictTimestampMillis(decision.createdAt);
        check(
          revokedMs !== null && createdMs !== null && revokedMs >= createdMs,
          "invalid_decision",
        );
        return saveNew("decisionRevocation", parsed.value);
      }
      if (op === "decisionConsume") {
        fields(input, ["op", "id", "decisionId", "consumedAt", "synthetic"]);
        const decisionId = key(input.decisionId);
        const decision = decisionRecordRow(decisionId);
        check(decision, "unknown_decision");
        check(decision.status === "active" && decision.oneTime, "invalid_decision");
        check(!hasDecisionStateEvent(decisionId), "invalid_decision");
        const parsed = parseDecisionConsumption({
          id,
          decisionId,
          consumedAt: input.consumedAt,
          synthetic: optionalBool(input.synthetic),
        });
        check(parsed.ok, "invalid_decision");
        const consumedMs = parseStrictTimestampMillis(parsed.value.consumedAt);
        const createdMs = parseStrictTimestampMillis(decision.createdAt);
        check(
          consumedMs !== null && createdMs !== null && consumedMs >= createdMs,
          "invalid_decision",
        );
        return saveNew("decisionConsumption", parsed.value);
      }
      if (op === "decisionExpire") {
        fields(input, ["op", "id", "decisionId", "expiredAt", "synthetic"]);
        const decisionId = key(input.decisionId);
        const decision = decisionRecordRow(decisionId);
        check(decision, "unknown_decision");
        check(decision.status === "active" && decision.expiresAt !== null, "invalid_decision");
        check(!hasDecisionStateEvent(decisionId), "invalid_decision");
        const parsed = parseDecisionExpiry({
          id,
          decisionId,
          expiredAt: input.expiredAt,
          synthetic: optionalBool(input.synthetic),
        });
        check(parsed.ok, "invalid_decision");
        const expiredMs = parseStrictTimestampMillis(parsed.value.expiredAt);
        const createdMs = parseStrictTimestampMillis(decision.createdAt);
        const expiresMs = parseStrictTimestampMillis(decision.expiresAt);
        check(
          expiredMs !== null &&
            createdMs !== null &&
            expiresMs !== null &&
            expiredMs >= createdMs &&
            expiredMs >= expiresMs,
          "invalid_decision",
        );
        return saveNew("decisionExpiry", parsed.value);
      }
      if (op === "decisionRequest") {
        fields(input, [
          "op", "id", "projectId", "decisionId", "object", "purpose", "scope",
          "environment", "permissions", "risk", "conditionsSatisfied", "requestedAt",
          "synthetic",
        ]);
        const decisionId = key(input.decisionId);
        const decision = decisionRecordRow(decisionId);
        check(decision, "unknown_decision");
        const projectId = key(input.projectId);
        check(decision.projectId === projectId, "invalid_decision");
        const parsed = parseDecisionRequest({
          id,
          projectId,
          decisionId,
          object: input.object,
          purpose: input.purpose,
          scope: input.scope,
          environment: input.environment,
          permissions: input.permissions,
          risk: input.risk,
          conditionsSatisfied: input.conditionsSatisfied,
          requestedAt: input.requestedAt,
          synthetic: optionalBool(input.synthetic),
        });
        check(parsed.ok, "invalid_decision");
        return saveNew("decisionRequest", parsed.value);
      }
      if (op === "inboxItem") {
        fields(input, [
          "op", "id", "projectId", "source", "kind", "title", "owner", "object",
          "purpose", "scope", "expiresAt", "conditions", "blocking", "priority",
          "locator", "basis", "decisionId", "reachability", "recordedAt", "changedAt",
          "synthetic",
        ]);
        const decisionId =
          input.decisionId === undefined || input.decisionId === null
            ? null
            : key(input.decisionId);
        if (decisionId !== null) check(decisionRecordRow(decisionId), "unknown_decision");
        const parsed = parseInboxItem({
          id,
          projectId: input.projectId,
          source: input.source,
          kind: input.kind,
          title: input.title,
          owner: input.owner,
          object: input.object,
          purpose: input.purpose,
          scope: input.scope,
          expiresAt: input.expiresAt,
          conditions: input.conditions,
          blocking: input.blocking,
          priority: input.priority,
          locator: input.locator,
          basis: input.basis,
          decisionId,
          reachability: input.reachability,
          recordedAt: input.recordedAt,
          changedAt: input.changedAt,
          synthetic: optionalBool(input.synthetic),
        });
        check(parsed.ok, "invalid_decision");
        return saveNew("inboxItem", parsed.value);
      }
      if (op === "unassignedTask") {
        fields(input, [
          "op", "id", "title", "owner", "dependsOn", "projectId", "goalId", "synthetic",
        ]);
        check(input.goalId === undefined || input.goalId === null, "invalid_input");
        const projectId = optionalKey(input.projectId);
        if (projectId) check(this.row("project", projectId), "unknown_project");
        const dependsOn = parseKeys(input.dependsOn, "invalid_dependency");
        for (const dep of dependsOn) {
          const parent = this.task(dep);
          check(
            dep !== id &&
              parent.goalId === null &&
              (parent.projectId ?? null) === (projectId ?? null),
            "invalid_dependency",
          );
        }
        const value: Task = {
          id,
          goalId: null,
          title: text(input.title),
          owner: key(input.owner ?? "hq"),
          dependsOn,
          version: 1,
          status: "ready",
          evidence: [],
          ...(projectId ? { projectId } : {}),
          ...(input.synthetic !== undefined ? { synthetic: optionalBool(input.synthetic) } : {}),
        };
        return saveNew("task", value);
      }
      if (op === "decision") {
        const goalId = key(input.goalId);
        check(this.row("goal", goalId), "unknown_goal");
        fields(input, ["op", "id", "goalId", "sourceRef", "summary", "synthetic"]);
        return saveNew("decision", {
          id,
          goalId,
          sourceRef: key(input.sourceRef),
          summary: text(input.summary),
          ...(input.synthetic !== undefined ? { synthetic: optionalBool(input.synthetic) } : {}),
        });
      }
      if (op === "task") {
        const goalId = key(input.goalId);
        check(this.row("goal", goalId), "unknown_goal");
        fields(input, [
          "op", "id", "goalId", "owner", "title", "dependsOn", "projectId",
          "keyResultId", "artifactRefs", "synthetic",
        ]);
        const deps = input.dependsOn ?? [];
        check(Array.isArray(deps) && new Set(deps).size === deps.length);
        // Immutable edges must point to older tasks in this goal.
        const dependsOn = deps.map(key);
        for (const dep of dependsOn) check(dep !== id && this.task(dep).goalId === goalId, "invalid_dependency");
        const projectId = optionalKey(input.projectId);
        if (projectId) {
          const projectRow = this.row("project", projectId);
          check(projectRow, "unknown_project");
          check(
            (JSON.parse(String(projectRow.data)) as BusinessProject).goalId === goalId,
            "invalid_project",
          );
        }
        const keyResultId = optionalKey(input.keyResultId);
        if (keyResultId) {
          check(projectId, "invalid_dependency");
          const keyResultRow = this.row("keyResult", keyResultId);
          check(keyResultRow, "invalid_dependency");
          check(
            (JSON.parse(String(keyResultRow.data)) as BusinessKeyResult).projectId === projectId,
            "invalid_dependency",
          );
        }
        const artifactRefs = parseKeys(input.artifactRefs, "invalid_dependency", true);
        const value: Task = {
          id,
          goalId,
          title: text(input.title),
          owner: key(input.owner ?? "hq"),
          dependsOn,
          version: 1,
          status: "ready",
          evidence: [],
          ...(projectId ? { projectId } : {}),
          ...(keyResultId ? { keyResultId } : {}),
          ...(artifactRefs.length > 0 ? { artifactRefs } : {}),
          ...(input.synthetic !== undefined ? { synthetic: optionalBool(input.synthetic) } : {}),
        };
        return saveNew("task", value);
      }
      check(false);
    });
  }

  operatingView(): OperatingView {
    check(!this.#lease, "lease_invalid");
    return this.transaction(() => {
      const rows = <T>(kind: Kind): T[] =>
        this.db
          .prepare("SELECT data FROM records WHERE kind=? ORDER BY rowid")
          .all(kind)
          .map((row) => JSON.parse(String(row.data)) as T);
      return deriveOperatingView({
        goals: rows<GoalRevision>("goal"),
        decisions: rows<BusinessDecision>("decision"),
        tasks: rows<Task>("task"),
        projects: rows<BusinessProject>("project"),
        keyResults: rows<BusinessKeyResult>("keyResult"),
        artifacts: rows<BusinessArtifact>("artifact"),
        sources: rows<BusinessSource>("source"),
        focusDeliveries: rows<BusinessFocus>("focusDelivery"),
        blockers: rows<BusinessBlocker>("blocker"),
      });
    }, false);
  }

  deliveryAcceptance(): DeliveryAcceptanceView {
    check(!this.#lease, "lease_invalid");
    return this.transaction(() => {
      const rows = <T>(kind: Kind): T[] =>
        this.db
          .prepare("SELECT data FROM records WHERE kind=? ORDER BY rowid")
          .all(kind)
          .map((row) => JSON.parse(String(row.data)) as T);
      return deriveDeliveryAcceptance(
        {
          deliverables: rows<DeliverableRecord>("deliverable"),
          criteria: rows<DeliverableCriterionRecord>("deliverableCriterion"),
          toolReceipts: rows<AcceptanceToolReceiptRecord>("acceptanceToolReceipt"),
        },
        { artifactRoot: this.deliveriesRoot },
      );
    }, false);
  }

  outcomeProgress(scopeProjectId: string | null = null): OutcomeProgressView {
    check(!this.#lease, "lease_invalid");
    return this.transaction(() => {
      const rows = <T>(kind: Kind): T[] =>
        this.db
          .prepare("SELECT data FROM records WHERE kind=? ORDER BY rowid")
          .all(kind)
          .map((row) => JSON.parse(String(row.data)) as T);
      return deriveOutcomeProgress(
        {
          workOrders: rows<OutcomeWorkOrderRecord>("workOrder"),
          items: rows<OutcomeItemRecord>("outcomeItem"),
          evidence: rows<OutcomeEvidenceRecord>("outcomeEvidence"),
          verifications: rows<OutcomeVerificationRecord>("outcomeVerification"),
        },
        { scopeProjectId },
      );
    }, false);
  }

  decisionInbox(scopeProjectId: string | null = null): DecisionInboxView {
    check(!this.#lease, "lease_invalid");
    return this.transaction(() => {
      const rows = <T>(kind: Kind): T[] =>
        this.db
          .prepare("SELECT data FROM records WHERE kind=? ORDER BY rowid")
          .all(kind)
          .map((row) => JSON.parse(String(row.data)) as T);
      return deriveDecisionInbox(
        {
          decisions: rows<DecisionRecord>("decisionRecord"),
          revocations: rows<DecisionRevocationRecord>("decisionRevocation"),
          consumptions: rows<DecisionConsumptionRecord>("decisionConsumption"),
          expiries: rows<DecisionExpiryRecord>("decisionExpiry"),
          inboxItems: rows<InboxItemRecord>("inboxItem"),
          requests: rows<DecisionRequestRecord>("decisionRequest"),
        },
        { scopeProjectId },
      );
    }, false);
  }

  adjustmentExecution(): AdjustmentExecutionView {
    check(!this.#lease, "lease_invalid");
    return this.transaction(() => {
      const rows = <T>(kind: Kind): T[] =>
        this.db
          .prepare("SELECT data FROM records WHERE kind=? ORDER BY rowid")
          .all(kind)
          .map((row) => JSON.parse(String(row.data)) as T);
      const adjustments = this.db
        .prepare(
          `SELECT goal_id, base_revision, result_revision, decider, created_at, data
           FROM goal_adjustments WHERE kind='direction_adjustment' ORDER BY rowid`,
        )
        .all()
        .map((row): DirectionAdjustmentRecord => {
          const data = JSON.parse(String(row.data)) as Record<string, unknown>;
          const adjustmentId = data.adjustmentId;
          check(typeof adjustmentId === "string" && adjustmentId.length > 0);
          check(data.kind === "recorded" || data.kind === "unchanged");
          return {
            adjustmentId,
            goalId: String(row.goal_id),
            baseRevision: Number(row.base_revision),
            resultRevision: Number(row.result_revision),
            decider: String(row.decider),
            createdAt: String(row.created_at),
            confirmationKind: data.kind,
          };
        });
      const revisions = this.db
        .prepare("SELECT goal_id, revision, data FROM goal_revisions ORDER BY goal_id, revision")
        .all()
        .map((row): GoalRevisionRecord => {
          const raw = JSON.parse(String(row.data)) as GoalRevision;
          return {
            goalId: String(row.goal_id),
            revision: Number(row.revision),
            fields: goalFieldsOf(raw),
          };
        });
      return deriveAdjustmentExecution({
        adjustments,
        goals: rows<GoalRevision>("goal"),
        revisions,
        tasks: rows<Task>("task"),
        deliveryReceipts: rows<DeliveryReceiptRecord>("deliveryReceipt"),
        orderUpdates: rows<OrderUpdateRecord>("orderUpdate"),
        executionReceipts: rows<ExecutionReceiptRecord>("executionReceipt"),
        writeInterfaces: rows<WriteInterfaceRecord>("writeInterface"),
      });
    }, false);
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
      const goals = rows<GoalRevision>("goal").sort((a, b) => b.priority - a.priority).map(goal => {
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
