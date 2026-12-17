import fs from "node:fs";
import type { DeliveryEvidence } from "./target.js";
import path from "node:path";
import { writeJsonAtomic } from "../engine/gate.js";
import { digest } from "../state/actions.js";
import type { RunProgress, RunWait, SessionDetail, SessionSummary } from "../types.js";

export interface RequirementInput {
  projectId: string;
  requirementId: string;
  title: string;
  acceptance: string[];
  /** Expected work orders, including those that have not run yet. */
  specIds?: string[];
  /** Explicit membership for a split or a replacement. References never transfer evidence to a new run. */
  requiredRunIds?: string[];
}

interface DeliverySummary {
  pipeline: DeliveryEvidence["pipeline"];
  local: "passed" | "pending" | "failed" | "unknown";
  delivery: RunProgress["delivery"];
  live: RunProgress["live"];
  interventionCount: number;
  executionMs: number | null;
  waitingMs: number | null;
  /** Recorded decision costs only. A missing cost is never counted as zero. */
  costUsd: number | null;
}

export interface RequirementRun extends DeliverySummary,
  Pick<SessionSummary, "specId" | "status" | "currentStage" | "startedAt" | "updatedAt" | "health" | "actions" | "revision"> {
  runId: string;
  previousRunId?: string;
  selected?: boolean;
  deliveryEvidence?: DeliveryEvidence;
  workflowVersion: string | null;
  visualAcceptance?: RunProgress["visualAcceptance"];
  wait?: RunWait;
  nextAction: string;
  stale: boolean;
}

export interface Requirement extends RequirementInput, DeliverySummary {
  factoryId: string;
  verifiedStages: Pick<DeliveryEvidence, "local" | "pipeline" | "delivery" | "live">;
  workOrders: Array<{ specId: string; runs: RequirementRun[] }>;
}

function requiredText(value: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("Expected non-empty requirement text");
  return value.trim();
}

function normalize(input: RequirementInput): RequirementInput {
  if (!Array.isArray(input?.acceptance) || !input.acceptance.length ||
      (input.specIds !== undefined && !Array.isArray(input.specIds)) ||
      (input.requiredRunIds !== undefined && (!Array.isArray(input.requiredRunIds) || !input.requiredRunIds.length ||
        input.requiredRunIds.some(id => typeof id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,255}$/.test(id))))) {
    throw new Error("Expected requirement acceptance criteria and optional work order IDs");
  }
  return {
    projectId: requiredText(input.projectId),
    requirementId: requiredText(input.requirementId),
    title: requiredText(input.title),
    acceptance: input.acceptance.map(requiredText),
    ...(input.specIds && { specIds: [...new Set(input.specIds.map(requiredText))] }),
    ...(input.requiredRunIds && { requiredRunIds: [...new Set(input.requiredRunIds)] }),
  };
}

function metadataDir(runsDir: string, factoryId: string, projectId: string): string {
  return path.join(runsDir, ".requirements", digest(requiredText(factoryId)), digest(requiredText(projectId)));
}

function filename(input: RequirementInput): string {
  return digest(input.requirementId) + ".json";
}

export function saveRequirement(runsDir: string, factoryId: string, input: RequirementInput): RequirementInput {
  const record = normalize(input);
  const file = path.join(metadataDir(runsDir, factoryId, record.projectId), filename(record));
  writeJsonAtomic(file, { factoryId, ...record });
  return record;
}

export function listRequirementMetadata(runsDir: string, factoryId: string, projectId: string): RequirementInput[] {
  const dir = metadataDir(runsDir, factoryId, projectId);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(name => name.endsWith(".json")).map(name => {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
    const record = normalize(raw);
    if (raw.factoryId !== factoryId || record.projectId !== projectId || filename(record) !== name) {
      throw new Error("Requirement scope mismatch");
    }
    return record;
  });
}

function total(values: Array<number | null | undefined>): number | null {
  if (!values.length) return null;
  let sum = 0;
  for (const value of values) {
    if (value == null || !Number.isFinite(value) || value < 0) return null;
    sum += value;
  }
  return sum;
}

function projectRun({ summary, state, receipt, progress, staleChecks, evidenceStale, deliveryEvidence }: SessionDetail): RequirementRun {
  const { sessionId, specId, status, currentStage, startedAt, updatedAt } = summary;
  const stale = Boolean(evidenceStale || staleChecks?.length);
  // During resume the previous receipt can still exist until a new gate is reached.
  const current = receipt?.status === status && receipt.runId === sessionId ? receipt : null;
  const confirmedRun = !stale && current?.status === "passed";
  const delivery = confirmedRun ? progress?.delivery ?? "unknown" : "unknown";
  const live = confirmedRun ? progress?.live ?? "unknown" : "unknown";
  const wait = summary.wait ?? state.wait;
  const nextAction = summary.health?.status === "needs_reconciliation" || summary.health?.status === "unconfirmed"
    ? "Check execution ownership and outstanding effects. Do not replay."
    : stale ? "Revalidate changed inputs."
    : confirmedRun && progress?.visualAcceptance && !progress.visualAcceptance.cleared
      ? "Visual acceptance required: " + progress.visualAcceptance.reason
    : confirmedRun && progress?.visualAcceptance?.required && delivery === "unknown" && live === "unknown"
      ? "Visual gate cleared. Check delivery and live evidence."
    : delivery === "review" || live === "review" ? "Review the pending observation."
    : delivery === "failed" || live === "failed" || live === "rolled_back" ? "Investigate external evidence."
    : delivery === "confirmed" && live === "confirmed" ? "Delivery and live evidence confirmed."
    : delivery === "confirmed" ? "Check live evidence."
    : live === "confirmed" ? "Check delivery evidence."
    : summary.actions?.nextAction ?? current?.nextAction ?? (wait ? "Resolve " + wait.reason + "."
      : status === "running" ? "Monitor execution." : "Inspect run state.");
  return {
    runId: sessionId, specId, status, currentStage, startedAt, updatedAt, stale,
    previousRunId: state.previousRunId, deliveryEvidence, pipeline: deliveryEvidence?.pipeline ?? "unknown",
    health: summary.health, actions: summary.actions, revision: summary.revision,
    ...(progress?.visualAcceptance ? { visualAcceptance: progress.visualAcceptance } : {}),
    workflowVersion: state.workflowVersion ?? null,
    wait,
    nextAction,
    local: stale ? "pending" : current?.evidence?.local ?? "unknown",
    delivery, live,
    interventionCount: progress?.interventionCount ?? summary.interventionCount ?? 0,
    executionMs: total([current?.executionMs]),
    waitingMs: total([current?.waitingMs ?? state.waitingMs]),
    costUsd: total((state.decisions ?? []).map(decision => decision.knownCostUsd)),
  };
}

function aggregate<T extends string>(values: Array<T | undefined>, success: T, unknown: T, failures: T[]): T {
  return failures.find(status => values.includes(status)) ??
    (values.length && values.every(value => value === success) ? success : unknown);
}

function summarize(orders: Requirement["workOrders"], input: RequirementInput) {
  const history = orders.flatMap(order => order.runs);
  const selected: Array<RequirementRun | undefined> = [];
  if (input.requiredRunIds) {
    for (const id of input.requiredRunIds) {
      selected.push(history.find(run => run.runId === id && run.actions?.kind !== "superseded"));
    }
    for (const specId of input.specIds ?? []) {
      if (!selected.some(run => run?.specId === specId)) selected.push(undefined);
    }
  } else {
    for (const { runs } of orders) {
      const current = runs.filter(run => run.actions?.kind !== "superseded");
      if (!current.some(run => run.revision)) {
        selected.push(current[0]);
        continue;
      }
      const units = new Set<string>();
      for (const run of current) {
        const revision = run.revision;
        const group = revision?.unitId ? digest([revision.unitId, revision.baseSha, revision.headSha,
          run.deliveryEvidence?.environment]) : run.runId;
        if (units.has(group)) continue;
        units.add(group);
        selected.push(run);
      }
    }
  }
  const members = new Set(selected);
  for (const run of history) run.selected = members.has(run);
  const bound = selected.map(run => run?.deliveryEvidence?.target === "verified" ? run.deliveryEvidence : undefined);
  const verifiedStages: Requirement["verifiedStages"] = {
    local: aggregate(selected.map((run, i) => run?.local === "failed" || run?.local === "pending" ? run.local : bound[i]?.local),
      "passed", "unknown", ["failed", "pending"]),
    pipeline: aggregate(bound.map(row => row?.pipeline), "confirmed", "unknown", ["rolled_back", "failed", "review", "pending"]),
    delivery: aggregate(bound.map(row => row?.delivery), "confirmed", "unknown", ["failed", "review", "pending"]),
    live: aggregate(bound.map(row => row?.live), "confirmed", "unknown", ["rolled_back", "failed", "review"]),
  };
  const versioned = !!input.requiredRunIds || history.some(row => row.revision);
  return {
    verifiedStages,
    local: aggregate(selected.map(run => run?.local), "passed", "unknown", ["failed", "pending"]),
    pipeline: verifiedStages.pipeline,
    delivery: versioned ? verifiedStages.delivery :
      aggregate(selected.map(run => run?.delivery), "confirmed", "unknown", ["failed", "review", "pending"]),
    live: versioned ? verifiedStages.live :
      aggregate(selected.map(run => run?.live), "confirmed", "unknown", ["rolled_back", "failed", "review"]),
    interventionCount: history.reduce((sum, run) => sum + run.interventionCount, 0),
    executionMs: total(history.map(run => run.executionMs)),
    waitingMs: total(history.map(run => run.waitingMs)),
    costUsd: total(history.map(run => run.costUsd)),
  };
}

export function buildRequirements(
  factoryId: string, details: SessionDetail[], metadata: RequirementInput[] = [],
  specs: Array<{ projectId: string; requirementId: string; specId: string }> = [],
): Requirement[] {
  const groups = new Map<string, { input: RequirementInput; orders: Map<string, RequirementRun[]> }>();
  function group(input: RequirementInput) {
    const key = JSON.stringify([input.projectId, input.requirementId]);
    let entry = groups.get(key);
    if (!entry) {
      const orders = new Map<string, RequirementRun[]>();
      for (const specId of input.specIds ?? []) orders.set(specId, []);
      entry = { input, orders };
      groups.set(key, entry);
    }
    return entry.orders;
  }
  for (const input of metadata) group(input);
  for (const { projectId, requirementId, specId } of specs) {
    const orders = group({ projectId, requirementId, title: requirementId, acceptance: [] });
    if (!orders.has(specId)) orders.set(specId, []);
  }
  for (const detail of details) {
    const { summary, state, receipt } = detail;
    const { projectId, specId, sessionId } = summary;
    const requirementId = summary.requirementId ?? state.requirementId ?? specId;
    if (summary.factoryId !== factoryId || state.runId !== sessionId ||
        [state, receipt].some(row => row && (row.specId !== specId ||
          (row.factoryId && row.factoryId !== factoryId) || (row.projectId && row.projectId !== projectId) ||
          (row.requirementId && row.requirementId !== requirementId)))) continue;
    // Unscoped legacy runs never inherit a registered project's identity.
    const orders = group({ projectId: projectId ?? "", requirementId, title: requirementId, acceptance: [] });
    const runs = orders.get(specId) ?? [];
    runs.push(projectRun(detail));
    orders.set(specId, runs);
  }
  return Array.from(groups.values(), ({ input, orders }) => {
    const workOrders = Array.from(orders, ([specId, runs]) => ({
      specId,
      runs: runs.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt) || b.runId.localeCompare(a.runId)),
    }));
    return { factoryId, ...input, workOrders, ...summarize(workOrders, input) };
  });
}
