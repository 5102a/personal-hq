import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertNoSecretLeak } from "../decision/protocols.js";
import { writeJsonAtomic } from "../engine/gate.js";
import { claim } from "../state/actions.js";
import {
  recordAdr,
  supersedeAdr,
  type AdrDirContext,
} from "../state/adr-store.js";
import {
  resolveScopeFiles,
  writeScopeMemory,
  type ScopePathContext,
} from "../state/scoped-store.js";
import { diagnoseTrace, type FailureMode } from "../trace/analytics.js";
import type { TraceDetail } from "../trace/api.js";
import type { AdrAutonomyRule, AdrRecord, AdrScope, AdrStatus, PersistenceScope } from "../types.js";

export type ExperienceKind = "lesson" | "anti_pattern";
export type ExperienceTargetType = "memory" | "adr";
export type ExperienceStatus = "pending_review" | "approved" | "rejected" | "rolled_back";

export interface ExperienceMemoryRollbackSnapshot {
  targetType: "memory";
  scope: PersistenceScope;
  scopeId?: string;
  memoryPath: string;
  existedBefore: boolean;
  previousContent: string;
  entryVersion: number;
}

export interface ExperienceAdrRollbackSnapshot {
  targetType: "adr";
  adrScope: AdrScope;
  adrId: string;
  adrFilePath?: string;
  previousStatus?: AdrStatus;
}

export type ExperienceRollbackSnapshot =
  | ExperienceMemoryRollbackSnapshot
  | ExperienceAdrRollbackSnapshot;

export interface ExperienceCandidate {
  id: string;
  status: ExperienceStatus;
  sourceTraceId: string;
  sourceRunId: string;
  sourceRunIds: string[];
  factoryId: string;
  projectId?: string;
  roleId?: string;
  pipelineId?: string;
  kind: ExperienceKind;
  targetType: ExperienceTargetType;
  scope: PersistenceScope;
  scopeId?: string;
  fingerprint: string;
  summary: string;
  ruleText: string;
  failureMode?: FailureMode | null;
  evidenceCount: number;
  createdAt: string;
  updatedAt: string;
  approvedAt?: string;
  rejectedAt?: string;
  rejectionReason?: string;
  rolledBackAt?: string;
  rollbackSnapshot?: ExperienceRollbackSnapshot;
}

export interface ExperienceStoreFile {
  apiVersion: "software-factory/v1";
  kind: "ExperienceStore";
  updatedAt: string;
  nextVersionSeq: number;
  candidates: ExperienceCandidate[];
}

export type ScopedMemoryInput = string | string[] | Record<string, string>;

export interface ExtractCandidatesOptions {
  minSuccessRepeats?: number;
}

export interface ApproveExperienceOptions {
  targetType?: ExperienceTargetType;
  scope?: PersistenceScope;
  scopeId?: string;
  adrTitle?: string;
  category?: string;
  autonomyRule?: AdrAutonomyRule;
}

export type ExperienceScopeContext = ScopePathContext & {
  projectId?: string;
  nativePreferred?: boolean;
};

const VALID_ADR_SCOPES = new Set<AdrScope>(["global", "factory", "project"]);

function normalizeText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/[`*_#>-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function computeFingerprint(parts: {
  kind: ExperienceKind;
  scope: PersistenceScope;
  scopeId?: string;
  roleId?: string;
  ruleText: string;
}): string {
  const canonical = JSON.stringify({
    kind: parts.kind,
    scope: parts.scope,
    scopeId: parts.scopeId ?? "",
    roleId: parts.roleId ?? "",
    rule: normalizeText(parts.ruleText),
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

function collectMemoryTexts(existingScopedMemory?: ScopedMemoryInput): string[] {
  if (!existingScopedMemory) return [];
  if (typeof existingScopedMemory === "string") {
    return existingScopedMemory.trim() ? [existingScopedMemory] : [];
  }
  if (Array.isArray(existingScopedMemory)) {
    return existingScopedMemory.filter((s) => typeof s === "string" && s.trim().length > 0);
  }
  return Object.values(existingScopedMemory).filter(
    (s): s is string => typeof s === "string" && s.trim().length > 0
  );
}

function isDuplicateInMemory(
  candidate: Pick<ExperienceCandidate, "fingerprint" | "summary" | "ruleText">,
  memoryTexts: string[]
): boolean {
  if (memoryTexts.length === 0) return false;
  const normRule = normalizeText(candidate.ruleText);
  const normSummary = normalizeText(candidate.summary);
  for (const raw of memoryTexts) {
    if (raw.includes(candidate.fingerprint)) return true;
    const normMem = normalizeText(raw);
    if (!normMem) continue;
    if (normRule && normMem.includes(normRule)) return true;
    if (normSummary && normSummary.length >= 16 && normMem.includes(normSummary)) return true;
  }
  return false;
}

function isDuplicateInAdrs(
  candidate: Pick<ExperienceCandidate, "fingerprint" | "summary" | "ruleText">,
  existingAdrs?: AdrRecord[]
): boolean {
  if (!existingAdrs || existingAdrs.length === 0) return false;
  const normRule = normalizeText(candidate.ruleText);
  const normSummary = normalizeText(candidate.summary);
  for (const adr of existingAdrs) {
    if (adr.status !== "active") continue;
    const combined = `${adr.title} ${adr.trigger} ${adr.decision} ${adr.rationale ?? ""}`;
    if (combined.includes(candidate.fingerprint)) return true;
    const normAdr = normalizeText(combined);
    if (normRule && normAdr.includes(normRule)) return true;
    if (normSummary && normSummary.length >= 16 && normAdr.includes(normSummary)) return true;
  }
  return false;
}

function atomicWriteTextExact(filePath: string, text: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, text, "utf8");
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    fs.copyFileSync(tmp, filePath);
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup failure
    }
  }
}

function resolveTargetScope(
  candidate: ExperienceCandidate,
  targetType: ExperienceTargetType,
  overrideScope?: PersistenceScope,
  overrideScopeId?: string,
  ctx?: ExperienceScopeContext
): { scope: PersistenceScope; scopeId?: string } {
  const scope = overrideScope ?? candidate.scope;
  if (targetType === "adr" && !VALID_ADR_SCOPES.has(scope as AdrScope)) {
    if (overrideScopeId || ctx?.projectId || candidate.projectId) {
      return { scope: "project", scopeId: overrideScopeId ?? ctx?.projectId ?? candidate.projectId };
    }
    if (ctx?.factoryRoot) {
      return { scope: "factory", scopeId: ctx.factoryId ?? candidate.factoryId };
    }
    return { scope: "global" };
  }
  if (scope === "global") return { scope: "global" };
  if (scope === "factory") return { scope: "factory", scopeId: overrideScopeId ?? ctx?.factoryId ?? candidate.factoryId };
  if (scope === "project") return { scope: "project", scopeId: overrideScopeId ?? ctx?.projectId ?? candidate.projectId ?? candidate.scopeId };
  if (scope === "pipeline") return { scope: "pipeline", scopeId: overrideScopeId ?? candidate.pipelineId ?? candidate.scopeId };
  return { scope: "role", scopeId: overrideScopeId ?? candidate.roleId ?? candidate.scopeId ?? "builder" };
}

function toAdrDirContext(ctx: ExperienceScopeContext, candidate: ExperienceCandidate): AdrDirContext {
  return {
    homeDir: ctx.homeDir,
    factoryRoot: ctx.factoryRoot,
    factoryId: ctx.factoryId ?? candidate.factoryId,
    projectId: ctx.projectId ?? candidate.projectId,
    projectRepo: ctx.projectRepo,
    nativePreferred: ctx.nativePreferred ?? ctx.integrationMode === "factory-native",
  };
}

/**
 * Governed Experience Store: extracts candidate lessons and anti-patterns from Trace records,
 * holds all extractions in `pending_review`, and supports versioned approval + exact rollback.
 */
export class ExperienceStore {
  readonly homeDir: string;
  readonly filePath: string;

  constructor(homeDir: string) {
    this.homeDir = path.resolve(homeDir);
    this.filePath = path.join(this.homeDir, "optimization", "experiences.json");
  }

  private readRaw(): ExperienceStoreFile {
    if (!fs.existsSync(this.filePath)) {
      return {
        apiVersion: "software-factory/v1",
        kind: "ExperienceStore",
        updatedAt: new Date(0).toISOString(),
        nextVersionSeq: 1,
        candidates: [],
      };
    }
    const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<ExperienceStoreFile>;
    return {
      apiVersion: "software-factory/v1",
      kind: "ExperienceStore",
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
      nextVersionSeq: typeof parsed.nextVersionSeq === "number" && parsed.nextVersionSeq >= 1 ? parsed.nextVersionSeq : 1,
      candidates: Array.isArray(parsed.candidates) ? parsed.candidates : [],
    };
  }

  private withLock<T>(fn: (store: ExperienceStoreFile) => { result: T; changed: boolean }): T {
    const release = claim(this.filePath + ".lock");
    try {
      const store = this.readRaw();
      const { result, changed } = fn(store);
      if (changed) {
        store.updatedAt = new Date().toISOString();
        assertNoSecretLeak(store);
        writeJsonAtomic(this.filePath, store);
      }
      return result;
    } finally {
      release();
    }
  }

  list(filter?: {
    status?: ExperienceStatus;
    kind?: ExperienceKind;
    factoryId?: string;
    projectId?: string;
    roleId?: string;
  }): ExperienceCandidate[] {
    const { candidates } = this.readRaw();
    return structuredClone(
      candidates.filter((c) => {
        if (filter?.status && c.status !== filter.status) return false;
        if (filter?.kind && c.kind !== filter.kind) return false;
        if (filter?.factoryId && c.factoryId !== filter.factoryId) return false;
        if (filter?.projectId && c.projectId !== filter.projectId) return false;
        if (filter?.roleId && c.roleId !== filter.roleId) return false;
        return true;
      })
    );
  }

  get(candidateId: string): ExperienceCandidate | undefined {
    const found = this.readRaw().candidates.find((c) => c.id === candidateId);
    return found ? structuredClone(found) : undefined;
  }

  /**
   * Extracts candidate lessons (repeated high-coverage successes) and anti-patterns (diagnosed failures)
   * into `"pending_review"`. Never writes directly to memory.md or ADRs.
   */
  extractCandidates(
    traces: TraceDetail[],
    existingScopedMemory?: ScopedMemoryInput,
    existingAdrs?: AdrRecord[],
    opts: ExtractCandidatesOptions = {}
  ): ExperienceCandidate[] {
    const minSuccessRepeats = Math.max(2, opts.minSuccessRepeats ?? 2);
    const memoryTexts = collectMemoryTexts(existingScopedMemory);

    // 1. Group repeated high-coverage passing traces by (factoryId, projectId, roleId, stage, provider/model)
    interface SuccessGroup {
      factoryId: string;
      projectId?: string;
      pipelineId?: string;
      roleId?: string;
      stage: string;
      providerId?: string;
      model?: string;
      specId: string;
      runs: Map<string, TraceDetail>;
    }
    const successGroups = new Map<string, SuccessGroup>();

    for (const trace of traces) {
      const isHighCoveragePass =
        trace.summary.status === "passed" &&
        trace.coverage.complete &&
        !trace.coverage.legacy &&
        trace.coverage.gaps.length === 0 &&
        trace.coverage.issues.length === 0;
      if (!isHighCoveragePass) continue;

      const spans = trace.projection.spans.filter((s) => !s.superseded);
      const agentSpans = spans.filter((s) => s.kind === "agent" && s.status === "passed");
      const representatives = agentSpans.length > 0 ? agentSpans : [undefined];

      for (const span of representatives) {
        const roleId = span?.role;
        const stage = span?.stage ?? "delivery";
        const providerId = span?.providerId;
        const model = span?.model;
        const key = JSON.stringify([
          trace.summary.factoryId,
          trace.summary.projectId ?? "",
          roleId ?? "",
          stage,
          providerId ?? "",
          model ?? "",
          trace.summary.specId,
        ]);
        const group = successGroups.get(key) ?? {
          factoryId: trace.summary.factoryId,
          projectId: trace.summary.projectId,
          pipelineId: trace.summary.pipelineId,
          roleId,
          stage,
          providerId,
          model,
          specId: trace.summary.specId,
          runs: new Map<string, TraceDetail>(),
        };
        group.runs.set(trace.summary.runId, trace);
        successGroups.set(key, group);
      }
    }

    const drafts: Array<Omit<ExperienceCandidate, "id" | "status" | "createdAt" | "updatedAt">> = [];

    for (const group of successGroups.values()) {
      if (group.runs.size < minSuccessRepeats) continue;
      const orderedRuns = [...group.runs.values()].sort(
        (a, b) =>
          b.summary.startedAt.localeCompare(a.summary.startedAt) ||
          b.summary.runId.localeCompare(a.summary.runId)
      );
      const latest = orderedRuns[0]!;
      const scope: PersistenceScope = group.projectId
        ? "project"
        : group.roleId
          ? "role"
          : "factory";
      const scopeId =
        scope === "project"
          ? group.projectId
          : scope === "role"
            ? group.roleId
            : group.factoryId;
      const routeDesc =
        group.providerId && group.model
          ? `${group.providerId}/${group.model}`
          : group.providerId ?? group.model ?? "default route";
      const roleLabel = group.roleId ?? "pipeline";
      const summary = `Proven ${group.stage} pattern for ${roleLabel} using ${routeDesc} (${group.runs.size} verified runs)`;
      const ruleText = `Prefer ${routeDesc} for role '${roleLabel}' at stage '${group.stage}' on spec '${group.specId}'; verified across ${group.runs.size} complete-coverage passing runs.`;
      const fingerprint = computeFingerprint({
        kind: "lesson",
        scope,
        scopeId,
        roleId: group.roleId,
        ruleText,
      });

      drafts.push({
        sourceTraceId: latest.summary.traceId,
        sourceRunId: latest.summary.runId,
        sourceRunIds: [...group.runs.keys()],
        factoryId: group.factoryId,
        projectId: group.projectId,
        roleId: group.roleId,
        pipelineId: group.pipelineId,
        kind: "lesson",
        targetType: "memory",
        scope,
        scopeId,
        fingerprint,
        summary,
        ruleText,
        evidenceCount: group.runs.size,
      });
    }

    // 2. Diagnose failing traces into anti-pattern rules (grouped by failure signature)
    interface FailureGroup {
      factoryId: string;
      projectId?: string;
      pipelineId?: string;
      roleId?: string;
      stage?: string;
      nodeId?: string;
      failureMode: FailureMode;
      reason?: string;
      hint: string;
      runs: Map<string, TraceDetail>;
    }
    const failureGroups = new Map<string, FailureGroup>();

    for (const trace of traces) {
      if (trace.summary.status === "passed") continue;
      const diag = diagnoseTrace(trace);
      if (diag.healthy || !diag.failureMode) continue;

      const failSpan = diag.firstFailureSpan;
      const roleId = failSpan?.role;
      const stage = failSpan?.stage;
      const nodeId = failSpan?.nodeId;
      const reason = failSpan?.reason;
      const key = JSON.stringify([
        trace.summary.factoryId,
        trace.summary.projectId ?? "",
        diag.failureMode,
        roleId ?? "",
        stage ?? "",
        nodeId ?? "",
      ]);
      const group = failureGroups.get(key) ?? {
        factoryId: trace.summary.factoryId,
        projectId: trace.summary.projectId,
        pipelineId: trace.summary.pipelineId,
        roleId,
        stage,
        nodeId,
        failureMode: diag.failureMode,
        reason,
        hint: diag.remediationHints[0] ?? `Avoid recurring '${diag.failureMode}' failure.`,
        runs: new Map<string, TraceDetail>(),
      };
      group.runs.set(trace.summary.runId, trace);
      failureGroups.set(key, group);
    }

    for (const group of failureGroups.values()) {
      const orderedRuns = [...group.runs.values()].sort(
        (a, b) =>
          b.summary.startedAt.localeCompare(a.summary.startedAt) ||
          b.summary.runId.localeCompare(a.summary.runId)
      );
      const latest = orderedRuns[0]!;
      const scope: PersistenceScope = group.projectId ? "project" : "factory";
      const scopeId = scope === "project" ? group.projectId : group.factoryId;
      const location = [group.stage, group.nodeId, group.roleId].filter(Boolean).join("/") || "run";
      const summary = `Avoid ${group.failureMode} at ${location}${group.reason ? ` (${group.reason})` : ""}`;
      const ruleText = `Anti-pattern [${group.failureMode}] at ${location}: ${group.hint}`;
      const fingerprint = computeFingerprint({
        kind: "anti_pattern",
        scope,
        scopeId,
        roleId: group.roleId,
        ruleText,
      });

      drafts.push({
        sourceTraceId: latest.summary.traceId,
        sourceRunId: latest.summary.runId,
        sourceRunIds: [...group.runs.keys()],
        factoryId: group.factoryId,
        projectId: group.projectId,
        roleId: group.roleId,
        pipelineId: group.pipelineId,
        kind: "anti_pattern",
        targetType: "adr",
        scope,
        scopeId,
        fingerprint,
        summary,
        ruleText,
        failureMode: group.failureMode,
        evidenceCount: group.runs.size,
      });
    }

    return this.withLock((store) => {
      const activeFingerprints = new Set<string>();
      const activeRules = new Set<string>();
      for (const existing of store.candidates) {
        if (existing.status === "pending_review" || existing.status === "approved") {
          activeFingerprints.add(existing.fingerprint);
          activeRules.add(normalizeText(existing.ruleText));
        }
      }

      const added: ExperienceCandidate[] = [];
      const now = new Date().toISOString();

      for (const draft of drafts) {
        assertNoSecretLeak(draft);
        const normRule = normalizeText(draft.ruleText);
        if (activeFingerprints.has(draft.fingerprint) || activeRules.has(normRule)) continue;
        if (isDuplicateInMemory(draft, memoryTexts)) continue;
        if (isDuplicateInAdrs(draft, existingAdrs)) continue;

        const candidate: ExperienceCandidate = {
          ...draft,
          id: `exp-${draft.fingerprint.slice(0, 12)}`,
          status: "pending_review",
          createdAt: now,
          updatedAt: now,
        };
        // Avoid rare id collision if a rolled-back/rejected record shared the same 12-hex prefix
        if (store.candidates.some((c) => c.id === candidate.id && (c.status === "pending_review" || c.status === "approved"))) {
          continue;
        }
        if (store.candidates.some((c) => c.id === candidate.id)) {
          candidate.id = `exp-${draft.fingerprint.slice(0, 12)}-${crypto.randomBytes(2).toString("hex")}`;
        }

        activeFingerprints.add(candidate.fingerprint);
        activeRules.add(normRule);
        store.candidates.push(candidate);
        added.push(structuredClone(candidate));
      }

      return { result: added, changed: added.length > 0 };
    });
  }

  /**
   * Approves a `"pending_review"` candidate, snapshots the prior `memory.md` or ADR state,
   * appends/records the governed artifact, and persists a rollback snapshot.
   */
  approve(
    candidateId: string,
    scopeCtx: ExperienceScopeContext,
    opts: ApproveExperienceOptions = {}
  ): ExperienceCandidate {
    return this.withLock((store) => {
      const idx = store.candidates.findIndex((c) => c.id === candidateId);
      if (idx === -1) {
        throw new Error(`Experience candidate '${candidateId}' not found.`);
      }
      const candidate = store.candidates[idx]!;
      if (candidate.status !== "pending_review") {
        throw new Error(
          `Experience candidate '${candidateId}' cannot be approved from status '${candidate.status}'.`
        );
      }

      const targetType = opts.targetType ?? candidate.targetType;
      const { scope, scopeId } = resolveTargetScope(
        candidate,
        targetType,
        opts.scope,
        opts.scopeId,
        scopeCtx
      );
      const now = new Date().toISOString();

      let rollbackSnapshot: ExperienceRollbackSnapshot;

      if (targetType === "memory") {
        const files = resolveScopeFiles(scope, scopeId, scopeCtx);
        const existedBefore = fs.existsSync(files.memoryPath);
        const previousContent = existedBefore ? fs.readFileSync(files.memoryPath, "utf8") : "";
        const entryVersion = store.nextVersionSeq++;
        const headerLabel = candidate.kind === "lesson" ? "Lesson" : "Anti-Pattern";
        const entryMarkdown = [
          `## [v${entryVersion}] ${headerLabel}: ${candidate.summary}`,
          `<!-- experience:${candidate.id} fingerprint:${candidate.fingerprint} -->`,
          `- Rule: ${candidate.ruleText}`,
          `- Provenance: trace=${candidate.sourceTraceId}, run=${candidate.sourceRunId}`,
        ].join("\n");
        assertNoSecretLeak(entryMarkdown);
        writeScopeMemory(scope, scopeId, scopeCtx, entryMarkdown, true);
        rollbackSnapshot = {
          targetType: "memory",
          scope,
          scopeId,
          memoryPath: files.memoryPath,
          existedBefore,
          previousContent,
          entryVersion,
        };
      } else {
        const adrScope = VALID_ADR_SCOPES.has(scope as AdrScope) ? (scope as AdrScope) : "factory";
        const adrCtx = toAdrDirContext(
          {
            ...scopeCtx,
            ...(adrScope === "project" && scopeId ? { projectId: scopeId } : {}),
            ...(adrScope === "factory" && scopeId ? { factoryId: scopeId } : {}),
          },
          candidate
        );
        const adr = recordAdr(adrCtx, {
          scope: adrScope,
          title: opts.adrTitle?.trim() || candidate.summary,
          category: opts.category ?? (candidate.kind === "anti_pattern" ? "anti-pattern" : "workflow"),
          trigger: `Observed across ${candidate.evidenceCount} run(s) (latest: ${candidate.sourceRunId}, trace: ${candidate.sourceTraceId})`,
          decision: candidate.ruleText,
          rationale: `Governed experience ${candidate.id} (fingerprint: ${candidate.fingerprint})`,
          autonomyRule:
            opts.autonomyRule ??
            (candidate.kind === "anti_pattern" ? "escalate_human" : "auto_allow"),
          appliesTo: candidate.roleId ? { roles: [candidate.roleId] } : undefined,
          source: "review_feedback",
          sourceRunId: candidate.sourceRunId,
        });
        rollbackSnapshot = {
          targetType: "adr",
          adrScope,
          adrId: adr.id,
          adrFilePath: adr.filePath,
          previousStatus: adr.status,
        };
      }

      const updated: ExperienceCandidate = {
        ...candidate,
        targetType,
        scope,
        scopeId,
        status: "approved",
        approvedAt: now,
        updatedAt: now,
        rollbackSnapshot,
      };
      store.candidates[idx] = updated;
      return { result: structuredClone(updated), changed: true };
    });
  }

  reject(candidateId: string, reason?: string): ExperienceCandidate {
    return this.withLock((store) => {
      const idx = store.candidates.findIndex((c) => c.id === candidateId);
      if (idx === -1) {
        throw new Error(`Experience candidate '${candidateId}' not found.`);
      }
      const candidate = store.candidates[idx]!;
      if (candidate.status !== "pending_review") {
        throw new Error(
          `Experience candidate '${candidateId}' cannot be rejected from status '${candidate.status}'.`
        );
      }
      const now = new Date().toISOString();
      const updated: ExperienceCandidate = {
        ...candidate,
        status: "rejected",
        rejectedAt: now,
        rejectionReason: reason,
        updatedAt: now,
      };
      store.candidates[idx] = updated;
      return { result: structuredClone(updated), changed: true };
    });
  }

  /**
   * Rolls back an approved experience: restores the exact pre-approval `memory.md` snapshot
   * or deprecates the created ADR cleanly, marking the candidate `"rolled_back"`.
   */
  rollback(candidateId: string, scopeCtx: ExperienceScopeContext): ExperienceCandidate {
    return this.withLock((store) => {
      const idx = store.candidates.findIndex((c) => c.id === candidateId);
      if (idx === -1) {
        throw new Error(`Experience candidate '${candidateId}' not found.`);
      }
      const candidate = store.candidates[idx]!;
      if (candidate.status !== "approved" || !candidate.rollbackSnapshot) {
        throw new Error(
          `Experience candidate '${candidateId}' cannot be rolled back from status '${candidate.status}'.`
        );
      }

      const snap = candidate.rollbackSnapshot;
      if (snap.targetType === "memory") {
        const files = resolveScopeFiles(snap.scope, snap.scopeId, scopeCtx);
        if (!snap.existedBefore) {
          fs.rmSync(files.memoryPath, { force: true });
        } else {
          atomicWriteTextExact(files.memoryPath, snap.previousContent);
        }
      } else {
        const adrCtx = toAdrDirContext(
          {
            ...scopeCtx,
            ...(snap.adrScope === "project" && candidate.projectId
              ? { projectId: candidate.projectId }
              : {}),
          },
          candidate
        );
        supersedeAdr(adrCtx, snap.adrScope, snap.adrId, null, "deprecated");
      }

      const now = new Date().toISOString();
      const updated: ExperienceCandidate = {
        ...candidate,
        status: "rolled_back",
        rolledBackAt: now,
        updatedAt: now,
      };
      store.candidates[idx] = updated;
      return { result: structuredClone(updated), changed: true };
    });
  }
}
