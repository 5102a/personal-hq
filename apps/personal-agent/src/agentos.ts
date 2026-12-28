import { join, isAbsolute } from "node:path";
import { existsSync, mkdirSync, writeFileSync, readFileSync, lstatSync } from "node:fs";
import { isDeepStrictEqual as same } from "node:util";
import {
  createFactoryKernel, managedProvider, checkAgentOs, type AgentOsBinding, type FactoryRole,
} from "../../software-factory/dist/src/kernel/index.js";
import { getBuiltinPreset } from "../../software-factory/dist/src/presets/index.js";
import { validateFactoryConfig, loadFactoryConfig } from "../../software-factory/dist/src/config/loader.js";
import { loadProjects, registerProjects } from "./projects.ts";
import { check } from "./store.ts";

type ProjectBinding = {
  space: string;
  runsDir: string;
  worktreesDir: string;
};
export type HostProfile = {
  binary: string;
  home?: string;
  app: string;
  factoryHome: string;
  projects: Record<string, ProjectBinding>;
  roles: Record<FactoryRole, Pick<AgentOsBinding, "candidates" | "required">>;
};
const roles = ["planner", "builder", "reviewer"] as const;

function prepareFactory(host: HostProfile, id: string, target: ProjectBinding) {
  const { space, runsDir, worktreesDir } = target;
  check(isAbsolute(runsDir) && isAbsolute(worktreesDir) && runsDir !== worktreesDir, "invalid_directories");
  const providers = Object.fromEntries(roles.map(role => {
    const selection = host.roles[role];
    const binding = { binary: host.binary, ...(host.home ? { home: host.home } : {}),
      app: host.app, space, role, candidates: selection.candidates, required: selection.required };
    return [role, managedProvider(binding)];
  }));
  const config = { apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: id },
    runtime: { transportMode: "local-only", useSharedAgentPool: false, runsDir, worktreesDir,
      commitMode: "verify-only", approvalMode: "three-gates", recoveryMode: "manual", ledgerPath: "./ledger/runs.jsonl" },
    roles: Object.fromEntries(roles.map(role => [role, { primary: role }])), providers,
    defaults: { maxRepairRounds: 2, escalateAfterSameCause: 2, stepTimeoutSec: 300,
      maxTotalMinutes: 20, cleanupWorktreeOnPass: false } };
  check(validateFactoryConfig(config).valid, "factory_invalid");
  return JSON.stringify(config, null, 2) + "\n";
}

// Private operator setup. Re-running it never silently replaces an existing project's settings.
export async function connectFactories(file: string, host: HostProfile) {
  const catalog = loadProjects(file);
  check(isAbsolute(host.factoryHome), "invalid_home");
  const kernel = createFactoryKernel({ homeDir: host.factoryHome, autoSeedDefaultFactory: false });
  const known = new Set(kernel.factories.list().map(row => row.id));
  const unique = new Set<string>();
  const rows = catalog.projects.map(p => {
    const id = p.factoryId;
    const target = Object.hasOwn(host.projects, p.id) && host.projects[p.id];
    check(target && /^[a-z0-9][a-z0-9_-]{1,63}$/.test(id), "missing_binding");
    for (const v of ["id:" + id, "space:" + target.space, target.worktreesDir, target.runsDir]) {
      check(!unique.has(v), "duplicate_binding");
      unique.add(v);
    }
    const content = prepareFactory(host, id, target);
    const root = join(host.factoryHome, "factories", id);
    const configPath = join(root, "factory.yaml");
    if (known.has(id)) check(kernel.factories.getPath(id).configPath === configPath, "factory_conflict");
    if (existsSync(root)) check(lstatSync(root).isDirectory() && existsSync(configPath) &&
      lstatSync(configPath).isFile() && readFileSync(configPath, "utf8") === content, "factory_conflict");
    return { id, root, configPath, content };
  });
  for (const { id, root, configPath, content } of rows) {
    if (!existsSync(root)) {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      for (const sub of ["pipelines", "projects", "specs", "ledger"]) mkdirSync(join(root, sub), { mode: 0o700 });
      const preset = getBuiltinPreset("minimal")!.render({ factoryId: id, transportMode: "local-only" });
      for (const [name, data] of Object.entries(preset.pipelines)) {
        writeFileSync(join(root, "pipelines", name + ".yaml"), data, { flag: "wx", mode: 0o600 });
      }
      writeFileSync(configPath, content, { flag: "wx", mode: 0o600 });
    }
    if (!known.has(id)) kernel.factories.register({ id, configPath });
  }
  return registerProjects(kernel, catalog);
}

export function projectCheck(file: string, factoryHome: string, project: string, role: FactoryRole,
    task: string, attempt: string, operation: Parameters<typeof checkAgentOs>[4]) {
  const { p, binding } = projectBinding(file, factoryHome, project, role);
  const receipt = checkAgentOs(binding, task, attempt, p.repo, operation);
  return { project, factoryId: p.factoryId, role, task, ...receipt };
}

// Reuse the registered factory and repository identity for memory and execution.
export function projectBinding(file: string, factoryHome: string, project: string, role: FactoryRole) {
  const p = loadProjects(file).projects.find(row => row.id === project);
  check(p && roles.includes(role), "unknown_route");
  const kernel = createFactoryKernel({ homeDir: factoryHome, autoSeedDefaultFactory: false });
  check(same(kernel.projects.get(p.id, p.factoryId).config, p.config), "project_conflict");
  const config = loadFactoryConfig(kernel.factories.getPath(p.factoryId).configPath);
  const provider = config.providers[role];
  check(config.roles[role].primary === role && provider?.kind === "local-cli" &&
    provider.agentOs?.role === role, "unmanaged_role");
  return { p, binding: provider.agentOs };
}
