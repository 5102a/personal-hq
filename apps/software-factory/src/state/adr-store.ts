import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { AdrAutonomyRule, AdrRecord, AdrScope, AdrStatus } from "../types.js";

const VALID_SCOPES: readonly AdrScope[] = ["global", "factory", "project"];
const VALID_STATUSES: readonly AdrStatus[] = ["active", "superseded", "deprecated"];
const VALID_AUTONOMY: readonly AdrAutonomyRule[] = [
  "auto_allow",
  "auto_deny",
  "ask_human",
  "escalate_human",
];

function atomicWriteText(filePath: string, text: string): void {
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
      // ignore cleanup error
    }
  }
}

function appendJsonLine(filePath: string, item: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, JSON.stringify(item) + "\n", "utf8");
}

function sanitizeId(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || fallback;
}

export interface AdrDirContext {
  homeDir: string;
  factoryRoot?: string;
  factoryId?: string;
  projectId?: string;
  projectRepo?: string;
  nativePreferred?: boolean;
}

/**
 * Resolves the ADR directory for a given scope.
 * For `project` scope in `factory-native` mode (or when `<repo>/.software-factory/adrs` exists),
 * prefers `<repo>/.software-factory/adrs` so architectural & preference ADRs version alongside code.
 */
export function resolveAdrDir(scope: AdrScope, ctx: AdrDirContext): string {
  if (scope === "global") {
    return path.join(ctx.homeDir, "adrs");
  }
  if (scope === "factory") {
    if (!ctx.factoryRoot) {
      throw new Error("factoryRoot is required for factory-scoped ADRs.");
    }
    return path.join(ctx.factoryRoot, "adrs");
  }
  if (!ctx.projectId) {
    throw new Error("projectId is required for project-scoped ADRs.");
  }
  if (ctx.projectRepo) {
    const nativeDir = path.join(ctx.projectRepo, ".software-factory", "adrs");
    if (ctx.nativePreferred || fs.existsSync(nativeDir)) {
      return nativeDir;
    }
  }
  if (!ctx.factoryRoot) {
    throw new Error("factoryRoot is required for managed project-scoped ADRs.");
  }
  return path.join(ctx.factoryRoot, "projects", ctx.projectId, "adrs");
}

export function renderAdrMarkdown(record: AdrRecord): string {
  const frontmatter: Record<string, unknown> = {
    id: record.id,
    scope: record.scope,
    ...(record.factoryId ? { factoryId: record.factoryId } : {}),
    ...(record.projectId ? { projectId: record.projectId } : {}),
    title: record.title,
    category: record.category,
    status: record.status,
    supersededBy: record.supersededBy ?? null,
    ...(record.appliesTo ? { appliesTo: record.appliesTo } : {}),
    autonomyRule: record.autonomyRule,
    source: record.source,
    ...(record.sourceRunId ? { sourceRunId: record.sourceRunId } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
  const body = [
    `# ${record.title}`,
    "",
    "## Trigger",
    record.trigger.trim(),
    "",
    "## Decision",
    record.decision.trim(),
    ...(record.rationale?.trim() ? ["", "## Rationale", record.rationale.trim()] : []),
    "",
  ].join("\n");
  return `---\n${stringifyYaml(frontmatter).trim()}\n---\n\n${body}`;
}

function extractSection(body: string, heading: string): string {
  const re = new RegExp(`^##[ \\t]+${heading}[^\\n]*\\n([\\s\\S]*?)(?=^##[ \\t]+|(?![\\s\\S]))`, "im");
  const m = body.match(re);
  return m ? m[1]!.trim() : "";
}

export function parseAdrMarkdown(raw: string, filePath?: string): AdrRecord | null {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return null;
  let meta: Record<string, unknown>;
  try {
    const parsed = parseYaml(match[1]!);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    meta = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const body = match[2] ?? "";
  const id = typeof meta.id === "string" && meta.id.trim() ? meta.id.trim() : path.basename(filePath ?? "adr", ".md");
  const scope = VALID_SCOPES.includes(meta.scope as AdrScope) ? (meta.scope as AdrScope) : "factory";
  const status = VALID_STATUSES.includes(meta.status as AdrStatus) ? (meta.status as AdrStatus) : "active";
  const autonomyRule = VALID_AUTONOMY.includes(meta.autonomyRule as AdrAutonomyRule)
    ? (meta.autonomyRule as AdrAutonomyRule)
    : "ask_human";

  const trigger = extractSection(body, "Trigger") || extractSection(body, "决策情境") || String(meta.trigger ?? "");
  const decision = extractSection(body, "Decision") || extractSection(body, "用户拍板偏好") || String(meta.decision ?? "");
  const rationale = extractSection(body, "Rationale") || extractSection(body, "原因") || (typeof meta.rationale === "string" ? meta.rationale : undefined);

  return {
    id,
    scope,
    factoryId: typeof meta.factoryId === "string" ? meta.factoryId : undefined,
    projectId: typeof meta.projectId === "string" ? meta.projectId : undefined,
    title: typeof meta.title === "string" && meta.title.trim() ? meta.title.trim() : id,
    category: typeof meta.category === "string" && meta.category.trim() ? meta.category.trim() : "workflow",
    status,
    supersededBy: typeof meta.supersededBy === "string" ? meta.supersededBy : null,
    appliesTo:
      meta.appliesTo && typeof meta.appliesTo === "object" && !Array.isArray(meta.appliesTo)
        ? (meta.appliesTo as AdrRecord["appliesTo"])
        : undefined,
    autonomyRule,
    trigger,
    decision,
    rationale,
    source:
      meta.source === "human_approval" ||
      meta.source === "manual_cli" ||
      meta.source === "manual_api" ||
      meta.source === "review_feedback"
        ? meta.source
        : "manual_cli",
    sourceRunId: typeof meta.sourceRunId === "string" ? meta.sourceRunId : undefined,
    createdAt: typeof meta.createdAt === "string" ? meta.createdAt : new Date().toISOString(),
    updatedAt: typeof meta.updatedAt === "string" ? meta.updatedAt : new Date().toISOString(),
    filePath,
  };
}

export function listAdrsInDir(dir: string): AdrRecord[] {
  if (!fs.existsSync(dir)) return [];
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.toLowerCase().endsWith(".md"))
    .map((d) => path.join(dir, d.name));
  const out: AdrRecord[] = [];
  for (const fp of entries) {
    try {
      const parsed = parseAdrMarkdown(fs.readFileSync(fp, "utf8"), fp);
      if (parsed) out.push(parsed);
    } catch {
      // skip malformed file
    }
  }
  out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return out;
}

export interface CreateAdrInput {
  id?: string;
  scope: AdrScope;
  title: string;
  category?: string;
  trigger: string;
  decision: string;
  rationale?: string;
  autonomyRule?: AdrAutonomyRule;
  appliesTo?: AdrRecord["appliesTo"];
  source?: AdrRecord["source"];
  sourceRunId?: string;
  supersedesId?: string;
}

export function recordAdr(ctx: AdrDirContext, input: CreateAdrInput): AdrRecord {
  const dir = resolveAdrDir(input.scope, ctx);
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  const dateStamp = now.slice(0, 10).replace(/-/g, "");
  const existing = listAdrsInDir(dir);
  const seq = String(existing.length + 1).padStart(3, "0");
  const scopePrefix = input.scope === "global" ? "g" : input.scope === "factory" ? "f" : "p";
  const defaultId = `adr-${scopePrefix}-${dateStamp}-${seq}`;
  const slug = sanitizeId(input.id ?? defaultId, defaultId);
  const filePath = path.join(dir, `${slug}.md`);

  const record: AdrRecord = {
    id: slug,
    scope: input.scope,
    factoryId: input.scope !== "global" ? ctx.factoryId : undefined,
    projectId: input.scope === "project" ? ctx.projectId : undefined,
    title: input.title.trim() || slug,
    category: input.category?.trim() || "workflow",
    status: "active",
    supersededBy: null,
    appliesTo: input.appliesTo,
    autonomyRule: input.autonomyRule ?? "ask_human",
    trigger: input.trigger.trim(),
    decision: input.decision.trim(),
    rationale: input.rationale?.trim() || undefined,
    source: input.source ?? "manual_cli",
    sourceRunId: input.sourceRunId,
    createdAt: now,
    updatedAt: now,
    filePath,
  };

  atomicWriteText(filePath, renderAdrMarkdown(record));
  appendJsonLine(path.join(dir, "index.jsonl"), {
    ts: now,
    action: "recorded",
    id: record.id,
    scope: record.scope,
    status: record.status,
    autonomyRule: record.autonomyRule,
    title: record.title,
  });

  if (input.supersedesId) {
    supersedeAdr(ctx, input.scope, input.supersedesId, record.id);
  }
  return record;
}

export function supersedeAdr(
  ctx: AdrDirContext,
  scope: AdrScope,
  adrId: string,
  supersededBy: string | null = null,
  newStatus: "superseded" | "deprecated" = "superseded"
): AdrRecord | null {
  const dir = resolveAdrDir(scope, ctx);
  const items = listAdrsInDir(dir);
  const target = items.find((i) => i.id === adrId);
  if (!target || !target.filePath) return null;
  const updated: AdrRecord = {
    ...target,
    status: newStatus,
    supersededBy,
    updatedAt: new Date().toISOString(),
  };
  atomicWriteText(target.filePath, renderAdrMarkdown(updated));
  appendJsonLine(path.join(dir, "index.jsonl"), {
    ts: updated.updatedAt,
    action: newStatus,
    id: updated.id,
    supersededBy,
  });
  return updated;
}

export interface RecallAdrsOptions {
  scopes?: AdrScope[];
  pipelineId?: string;
  roleId?: string;
  stage?: string;
  tags?: string[];
  queryText?: string;
  limit?: number;
  includeInactive?: boolean;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fa5_-]+/)
    .filter((t) => t.length >= 2);
}

/**
 * Recalls relevant ADRs across the scope hierarchy (global -> factory -> project),
 * filtering by pipeline/role/stage/tag applicability and scoring relevance against queryText.
 */
export function recallAdrs(ctx: AdrDirContext, opts: RecallAdrsOptions = {}): AdrRecord[] {
  const scopes: AdrScope[] = opts.scopes?.length
    ? opts.scopes
    : (["global", "factory", "project"] as AdrScope[]);
  const collected: AdrRecord[] = [];
  const seenDirs = new Set<string>();

  for (const scope of scopes) {
    if (scope === "factory" && !ctx.factoryRoot) continue;
    if (scope === "project" && !ctx.projectId) continue;
    try {
      const dir = resolveAdrDir(scope, ctx);
      if (seenDirs.has(dir)) continue;
      seenDirs.add(dir);
      collected.push(...listAdrsInDir(dir));
    } catch {
      // scope unavailable in current context
    }
  }

  const queryTokens = opts.queryText ? new Set(tokenize(opts.queryText)) : new Set<string>();
  const scopePriority: Record<AdrScope, number> = { project: 3, factory: 2, global: 1 };

  const scored = collected
    .filter((adr) => opts.includeInactive || adr.status === "active")
    .filter((adr) => {
      const ap = adr.appliesTo;
      if (!ap) return true;
      if (opts.pipelineId && ap.pipelines?.length && !ap.pipelines.includes(opts.pipelineId)) return false;
      if (opts.roleId && ap.roles?.length && !ap.roles.includes(opts.roleId)) return false;
      if (opts.stage && ap.stages?.length && !ap.stages.includes(opts.stage)) return false;
      if (opts.tags?.length && ap.tags?.length) {
        const hasTag = opts.tags.some((t) => ap.tags!.includes(t));
        if (!hasTag) return false;
      }
      return true;
    })
    .map((adr) => {
      let score = scopePriority[adr.scope] * 2;
      if (queryTokens.size > 0) {
        const hay = `${adr.title} ${adr.category} ${adr.trigger} ${adr.decision} ${adr.rationale ?? ""}`;
        const adrTokens = tokenize(hay);
        let hits = 0;
        for (const t of adrTokens) {
          if (queryTokens.has(t)) hits++;
        }
        score += Math.min(hits, 10);
      }
      if (adr.autonomyRule === "escalate_human" || adr.autonomyRule === "auto_deny") {
        score += 1.5; // bias safety boundaries upward
      }
      return { adr, score };
    });

  scored.sort((a, b) => b.score - a.score || b.adr.updatedAt.localeCompare(a.adr.updatedAt));
  const limit = opts.limit ?? 12;
  return scored.slice(0, limit).map((s) => s.adr);
}

export function formatAdrsForPrompt(adrs: AdrRecord[], maxChars = 4000): string {
  if (!adrs.length) return "";
  const lines: string[] = [
    "### Recorded User Decision Preferences (ADRs)",
    "Follow these active precedents. When a rule says `auto_allow`, you may proceed autonomously; when it says `escalate_human` or `ask_human` (or when facing an uncovered high-risk fork), pause and escalate to Human.",
    "",
  ];
  let total = lines.join("\n").length;
  for (const adr of adrs) {
    const entry = [
      `- [${adr.id}] (${adr.scope} | ${adr.autonomyRule} | ${adr.category}) **${adr.title}**`,
      `  - Trigger: ${adr.trigger}`,
      `  - Decision: ${adr.decision}`,
      ...(adr.rationale ? [`  - Rationale: ${adr.rationale}`] : []),
    ].join("\n");
    if (total + entry.length + 2 > maxChars) break;
    lines.push(entry);
    total += entry.length + 1;
  }
  return lines.join("\n");
}
