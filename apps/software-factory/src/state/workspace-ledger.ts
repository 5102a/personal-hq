import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SideEffectKind, SideEffectRecord, WorkspaceRecord, WorkspaceStatus } from "../types.js";
import { removeWorktree } from "../workspace/git-worktree.js";

function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    fs.copyFileSync(tmp, filePath);
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
  }
}

export interface WorkspaceRegistryFile {
  apiVersion: "software-factory/v1";
  kind: "WorkspaceRegistry";
  updatedAt: string;
  workspaces: WorkspaceRecord[];
}

export function getWorkspacesRegistryPath(factoryRoot: string): string {
  return path.join(factoryRoot, "workspaces.json");
}

export function getArtifactsLedgerPath(factoryRoot: string): string {
  return path.join(factoryRoot, "artifacts.jsonl");
}

export function loadWorkspaceRegistry(factoryRoot: string): WorkspaceRegistryFile {
  const fp = getWorkspacesRegistryPath(factoryRoot);
  if (!fs.existsSync(fp)) {
    return {
      apiVersion: "software-factory/v1",
      kind: "WorkspaceRegistry",
      updatedAt: new Date().toISOString(),
      workspaces: [],
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, "utf8")) as WorkspaceRegistryFile;
    if (Array.isArray(parsed.workspaces)) return parsed;
  } catch {
    // ignore corrupt file and reset cleanly
  }
  return {
    apiVersion: "software-factory/v1",
    kind: "WorkspaceRegistry",
    updatedAt: new Date().toISOString(),
    workspaces: [],
  };
}

export function upsertWorkspaceRecord(
  factoryRoot: string,
  record: Omit<WorkspaceRecord, "createdAt" | "updatedAt"> & {
    createdAt?: string;
    updatedAt?: string;
  }
): WorkspaceRecord {
  const reg = loadWorkspaceRegistry(factoryRoot);
  const now = new Date().toISOString();
  const idx = reg.workspaces.findIndex((w) => w.workspaceId === record.workspaceId);
  const existing = idx >= 0 ? reg.workspaces[idx] : undefined;
  const mergedOwnerRoles = Array.from(
    new Set([...(existing?.ownerRoles ?? []), ...(record.ownerRoles ?? [])])
  );
  const next: WorkspaceRecord = {
    ...(existing ?? {}),
    ...record,
    ownerRoles: mergedOwnerRoles,
    createdAt: existing?.createdAt ?? record.createdAt ?? now,
    updatedAt: record.updatedAt ?? now,
  };
  if (idx >= 0) {
    reg.workspaces[idx] = next;
  } else {
    reg.workspaces.unshift(next);
  }
  reg.updatedAt = now;
  atomicWriteJson(getWorkspacesRegistryPath(factoryRoot), reg);
  return next;
}

export function updateWorkspaceStatus(
  factoryRoot: string,
  workspaceId: string,
  patch: {
    status?: WorkspaceStatus;
    ownerRole?: string;
    commitSha?: string | null;
    changedFilesCount?: number;
    prunedAt?: string | null;
  }
): WorkspaceRecord | null {
  const reg = loadWorkspaceRegistry(factoryRoot);
  const idx = reg.workspaces.findIndex((w) => w.workspaceId === workspaceId);
  if (idx < 0) return null;
  const cur = reg.workspaces[idx]!;
  const now = new Date().toISOString();
  const ownerRoles = patch.ownerRole
    ? Array.from(new Set([...cur.ownerRoles, patch.ownerRole]))
    : cur.ownerRoles;
  const next: WorkspaceRecord = {
    ...cur,
    status: patch.status ?? cur.status,
    ownerRoles,
    commitSha: patch.commitSha !== undefined ? patch.commitSha : cur.commitSha,
    changedFilesCount:
      patch.changedFilesCount !== undefined ? patch.changedFilesCount : cur.changedFilesCount,
    prunedAt: patch.prunedAt !== undefined ? patch.prunedAt : cur.prunedAt,
    updatedAt: now,
  };
  reg.workspaces[idx] = next;
  reg.updatedAt = now;
  atomicWriteJson(getWorkspacesRegistryPath(factoryRoot), reg);
  return next;
}

export interface ListWorkspacesFilter {
  projectId?: string;
  roleId?: string;
  status?: WorkspaceStatus;
}

export function listWorkspaces(
  factoryRoot: string,
  filter: ListWorkspacesFilter = {}
): Array<WorkspaceRecord & { existsOnDisk: boolean }> {
  const reg = loadWorkspaceRegistry(factoryRoot);
  return reg.workspaces
    .filter((w) => (!filter.projectId || w.projectId === filter.projectId))
    .filter((w) => (!filter.roleId || w.ownerRoles.includes(filter.roleId)))
    .filter((w) => (!filter.status || w.status === filter.status))
    .map((w) => ({
      ...w,
      existsOnDisk: Boolean(w.worktreePath && fs.existsSync(w.worktreePath)),
    }));
}

export interface PruneWorkspacesOptions {
  workspaceIds?: string[];
  projectId?: string;
  roleId?: string;
  includeActive?: boolean;
  deleteBranch?: boolean;
}

export interface PruneWorkspacesResult {
  pruned: string[];
  skipped: Array<{ workspaceId: string; reason: string }>;
  errors: Array<{ workspaceId: string; error: string }>;
}

export function pruneWorkspaces(
  factoryRoot: string,
  opts: PruneWorkspacesOptions = {},
  runsDir = path.join(factoryRoot, "runs"),
): PruneWorkspacesResult {
  const reg = loadWorkspaceRegistry(factoryRoot);
  const pruned: string[] = [];
  const skipped: Array<{ workspaceId: string; reason: string }> = [];
  const errors: Array<{ workspaceId: string; error: string }> = [];
  const now = new Date().toISOString();

  for (let i = 0; i < reg.workspaces.length; i++) {
    const w = reg.workspaces[i]!;
    if (opts.workspaceIds?.length && !opts.workspaceIds.includes(w.workspaceId)) continue;
    if (opts.projectId && w.projectId !== opts.projectId) continue;
    if (opts.roleId && !w.ownerRoles.includes(opts.roleId)) continue;
    if (w.status === "pruned") {
      skipped.push({ workspaceId: w.workspaceId, reason: "already pruned" });
      continue;
    }
    if (w.status === "active" && !opts.includeActive) {
      skipped.push({ workspaceId: w.workspaceId, reason: "still active (pass includeActive to force)" });
      continue;
    }
    try {
      const dir = path.join(runsDir, w.runId);
      const file = path.join(dir, "state.json");
      if (fs.existsSync(path.join(dir, "recovery.pending.json")) ||
          (fs.existsSync(file) && JSON.parse(fs.readFileSync(file, "utf8")).status === "running")) {
        skipped.push({ workspaceId: w.workspaceId, reason: "active or unconfirmed execution" });
        continue;
      }
      if (w.worktreePath && fs.existsSync(w.worktreePath) && w.targetRepo && fs.existsSync(w.targetRepo)) {
        removeWorktree(
          w.targetRepo,
          w.worktreePath,
          opts.deleteBranch ? w.worktreeBranch : undefined
        );
      }
      reg.workspaces[i] = {
        ...w,
        status: "pruned",
        prunedAt: now,
        updatedAt: now,
      };
      pruned.push(w.workspaceId);
    } catch (err) {
      errors.push({
        workspaceId: w.workspaceId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  reg.updatedAt = now;
  atomicWriteJson(getWorkspacesRegistryPath(factoryRoot), reg);
  return { pruned, skipped, errors };
}

export function recordSideEffect(
  factoryRoot: string | undefined,
  runDir: string,
  input: Omit<SideEffectRecord, "id" | "ts"> & { id?: string; ts?: string }
): SideEffectRecord {
  const record: SideEffectRecord = {
    ...input,
    id: input.id ?? `se-${crypto.randomBytes(4).toString("hex")}`,
    ts: input.ts ?? new Date().toISOString(),
  };

  // Append to run-local side-effects.json array
  const runSideEffectsPath = path.join(runDir, "side-effects.json");
  let existing: SideEffectRecord[] = [];
  if (fs.existsSync(runSideEffectsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(runSideEffectsPath, "utf8"));
      if (Array.isArray(parsed)) existing = parsed as SideEffectRecord[];
    } catch {
      existing = [];
    }
  }
  existing.push(record);
  atomicWriteJson(runSideEffectsPath, existing);

  // Append to factory-wide artifacts.jsonl ledger
  if (factoryRoot) {
    const ledgerPath = getArtifactsLedgerPath(factoryRoot);
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.appendFileSync(ledgerPath, JSON.stringify(record) + "\n", "utf8");
  }
  return record;
}

export interface ListArtifactsFilter {
  runId?: string;
  projectId?: string;
  pipelineId?: string;
  roleId?: string;
  kind?: SideEffectKind;
  limit?: number;
}

export function listArtifacts(
  factoryRoot: string,
  filter: ListArtifactsFilter = {}
): SideEffectRecord[] {
  const fp = getArtifactsLedgerPath(factoryRoot);
  if (!fs.existsSync(fp)) return [];
  const lines = fs.readFileSync(fp, "utf8").split(/\r?\n/).filter(Boolean);
  const items: SideEffectRecord[] = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as SideEffectRecord;
      if (filter.runId && parsed.runId !== filter.runId) continue;
      if (filter.projectId && parsed.projectId !== filter.projectId) continue;
      if (filter.pipelineId && parsed.pipelineId !== filter.pipelineId) continue;
      if (filter.roleId && parsed.roleId !== filter.roleId) continue;
      if (filter.kind && parsed.kind !== filter.kind) continue;
      items.push(parsed);
    } catch {
      // skip malformed line
    }
  }
  items.reverse(); // newest first
  return items.slice(0, filter.limit ?? 200);
}
