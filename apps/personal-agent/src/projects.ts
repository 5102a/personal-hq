import { digest } from "../../software-factory/dist/src/state/actions.js";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import type { SoftwareFactoryKernel } from "../../software-factory/dist/src/kernel/index.js";
import type { PaScope } from "../../software-factory/dist/src/pa/protocol.js";
import { validateProjectConfig } from "../../software-factory/dist/src/config/loader.js";
import { resolveBase } from "../../software-factory/dist/src/workspace/git-worktree.js";
import { check, fields, text } from "./store.ts";

function id(value: unknown) {
  check(typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value), "invalid_project");
  return value;
}

function relative(value: unknown) {
  const path = text(value);
  check(!/[\\:\x00-\x1f]/.test(path) && !path.split("/").some(p => ["", ".", ".."].includes(p)), "invalid_project");
  return path;
}

// Only an operator-controlled file can supply a repository, write scope or executable check.
export function loadProjects(file: string) {
  check(isAbsolute(file) && lstatSync(file).isFile() && lstatSync(file).size <= 1048576, "invalid_project");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  fields(raw, ["schema", "factoryId", "callerId", "projects"]);
  check(raw.schema === "pa-projects-v1" && Array.isArray(raw.projects) && raw.projects.length > 0);
  const factoryId = raw.factoryId === undefined ? undefined : id(raw.factoryId);
  const callerId = id(raw.callerId);
  const repos = new Set<string>(), names = new Set<string>();
  const projects = raw.projects.map(row => {
    fields(row, ["id", "factoryId", "repo", "baseSha", "guide", "allowedPaths", "checks", "riskLevel"]);
    const factory = id(row.factoryId === undefined ? factoryId : row.factoryId);
    const riskLevel = row.riskLevel === undefined ? "green" : row.riskLevel;
    check(riskLevel === "green" || riskLevel === "yellow" || riskLevel === "red", "invalid_project");
    const projectId = id(row.id), repo = realpathSync.native(resolve(dirname(file), text(row.repo)));
    const key = process.platform === "win32" ? repo.toLowerCase() : repo;
    check(lstatSync(repo).isDirectory() && !repos.has(key) && !names.has(projectId), "invalid_project");
    repos.add(key); names.add(projectId);
    const baseSha = text(row.baseSha);
    check(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseSha) && Array.isArray(row.allowedPaths) &&
      row.allowedPaths.length && Array.isArray(row.checks) && row.checks.length, "invalid_project");
    const allowedPaths = row.allowedPaths.map(relative);
    check(!allowedPaths.some(p => /^[*?]/.test(p)), "invalid_project");
    const checks = row.checks.map(item => {
      fields(item, ["name", "command", "timeoutSec"]);
      const timeoutSec = item.timeoutSec;
      check(typeof timeoutSec === "number" && Number.isSafeInteger(timeoutSec) && timeoutSec > 0 && timeoutSec <= 3600);
      return { name: id(item.name), command: text(item.command), timeoutSec };
    });
    check(new Set(checks.map(c => c.name)).size === checks.length, "invalid_project");
    const validation = validateProjectConfig({
      apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: projectId, name: projectId },
      target: { repo, baseBranch: baseSha, ...(row.guide ? { agentsGuide: relative(row.guide) } : {}) },
      defaults: { riskLevel, scope: { allowedPaths, forbiddenPaths: [".env*", "*.secret", "holdout/**"] },
        gates: { deterministic: checks, review: { enabled: true, requireApprove: true } } },
    });
    check(validation.valid && validation.project, "invalid_project");
    return { id: projectId, factoryId: factory, repo, baseSha, checks, config: validation.project };
  });
  return { factoryId, callerId, projects };
}
export type Catalog = ReturnType<typeof loadProjects>;

export function projectSummary(catalog: Catalog) {
  return catalog.projects.map(p => ({ id: p.id, factoryId: p.factoryId, riskLevel: p.config.defaults?.riskLevel, baseSha: p.baseSha, checks: p.checks.map(c => c.name) }));
}

export function projectRoute(catalog: Catalog, selected: unknown, previous?: PaScope, env = process.env) {
  const projectId = id(selected ?? previous?.projectId);
  const profile = catalog.projects.find(p => p.id === projectId);
  check(profile, "unknown_project");
  const scope = { factoryId: profile.factoryId, projectId, callerId: catalog.callerId };
  check(!previous || same(previous, scope), "scope_mismatch");
  const tokens = JSON.parse(env.SF_PA_PROJECT_TOKENS ?? "{}");
  check(tokens && typeof tokens === "object" && !Array.isArray(tokens) && Object.hasOwn(tokens, projectId), "connection_unavailable");
  const token = tokens[projectId];
  check(typeof token === "string" && /^[A-Za-z0-9._~+\/-]+=*$/.test(token) && Object.values(tokens).filter(t => t === token).length === 1, "connection_unavailable");
  return { scope, token, profile, profileDigest: digest(profile.config) };
}

export async function registerProjects(kernel: SoftwareFactoryKernel, catalog: Catalog, revision = (repo: string, sha: string) =>
  resolveBase(repo, sha, process.platform === "win32" ? { silentExecMode: "pythonw", pythonwPath: process.env.PA_PYTHONW } : {})) {
  const { projects } = catalog;
  const known = new Map<string, Set<string>>();
  // Preflight the entire catalog. Re-importing the same file must not overwrite project policy.
  for (const p of projects) {
    check(await revision(p.repo, p.baseSha) === p.baseSha, "base_mismatch");
    const { factoryId } = p;
    if (!known.has(factoryId)) known.set(factoryId, new Set(kernel.projects.list(factoryId).map(row => row.id)));
    if (known.get(factoryId)!.has(p.id)) check(same(kernel.projects.get(p.id, factoryId).config, p.config), "project_conflict");
  }
  for (const { id, factoryId, repo, config } of projects) {
    if (!known.get(factoryId)!.has(id)) kernel.projects.upsert({ id, repo, config }, factoryId);
    check(same(kernel.projects.get(id, factoryId).config, config), "project_conflict");
  }
  return projectSummary(catalog);
}
