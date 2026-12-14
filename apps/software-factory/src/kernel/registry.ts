import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { loadFactoryConfig, validateFactoryConfig, validateProjectConfig } from "../config/loader.js";
import {
  DEFAULT_OFFICIAL_PRESET_ID,
  getBuiltinPreset,
} from "../presets/index.js";
import type {
  FactoryRegistryEntry,
  FactoryRegistryFile,
  TransportMode,
} from "../types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FACTORY_ID_PATTERN = /^[a-z0-9][a-z0-9-_]{1,63}$/;

function localMetadata(file: string): unknown {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 256 * 1024) return;
    return parseYaml(fs.readFileSync(file, "utf8"), { maxAliasCount: 0 });
  } catch {
    return;
  }
}

export function findPackageRoot(startDir = __dirname): string {
  let cur = startDir;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(cur, "package.json"))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(startDir, "..", "..");
}

let cachedPackageVersion: string | undefined;

export function getPackageVersion(): string {
  if (cachedPackageVersion) return cachedPackageVersion;
  try {
    const pkgPath = path.join(findPackageRoot(), "package.json");
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      cachedPackageVersion = parsed.version.trim();
      return cachedPackageVersion;
    }
  } catch {
    // ignore
  }
  return "0.0.0";
}

export function defaultFactoryHomeDir(): string {
  const envHome = process.env.SF_HOME?.trim();
  if (envHome) return path.resolve(envHome);
  return path.join(os.homedir(), ".software-factory");
}

export function slugifyFactoryId(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (!slug || slug.length < 2) return "factory-default";
  return /^[a-z0-9]/.test(slug) ? slug : `f-${slug}`;
}

export interface RegisterFactoryInput {
  id?: string;
  configPath: string;
  name?: string;
  description?: string;
  specsDir?: string;
  projectsDir?: string;
  pipelinesDir?: string;
  runsDir?: string;
  tags?: string[];
  enabled?: boolean;
  setDefault?: boolean;
}

export interface CreateManagedFactoryInput {
  id: string;
  name?: string;
  description?: string;
  preset?: string;
  transportMode?: TransportMode;
  tags?: string[];
  setDefault?: boolean;
  overwrite?: boolean;
}

export class FactoryRegistryStore {
  readonly homeDir: string;
  readonly factoriesDir: string;
  readonly registryPath: string;
  private readonly autoSeedDefaultFactory: boolean;
  private readonly defaultBuiltinConfigPath?: string;

  constructor(opts?: {
    homeDir?: string;
    autoSeedDefaultFactory?: boolean;
    defaultConfigPath?: string;
  }) {
    this.homeDir = path.resolve(opts?.homeDir ?? defaultFactoryHomeDir());
    this.factoriesDir = path.join(this.homeDir, "factories");
    this.registryPath = path.join(this.homeDir, "registry.yaml");
    this.autoSeedDefaultFactory = opts?.autoSeedDefaultFactory !== false;
    if (opts?.defaultConfigPath) {
      const candidate = path.resolve(opts.defaultConfigPath);
      if (fs.existsSync(candidate)) {
        this.defaultBuiltinConfigPath = candidate;
      }
    }
  }

  private materializeManagedFactoryFiles(input: CreateManagedFactoryInput): FactoryRegistryEntry {
    const id = input.id.trim();
    if (!FACTORY_ID_PATTERN.test(id)) {
      throw new Error(`Invalid factory id '${id}'. Must match /^[a-z0-9][a-z0-9-_]{1,63}$/.`);
    }
    const presetId = input.preset?.trim() || DEFAULT_OFFICIAL_PRESET_ID;
    const preset = getBuiltinPreset(presetId);
    if (!preset) {
      throw new Error(`Unknown official factory preset '${presetId}'.`);
    }

    const rootDir = path.join(this.factoriesDir, id);
    const configPath = path.join(rootDir, "factory.yaml");
    if (fs.existsSync(configPath) && !input.overwrite) {
      throw new Error(`Managed factory '${id}' already exists at ${rootDir}`);
    }

    const projectsDir = path.join(rootDir, "projects");
    const pipelinesDir = path.join(rootDir, "pipelines");
    const specsDir = path.join(rootDir, "specs");
    const holdoutDir = path.join(rootDir, "holdout");
    const runsDir = path.join(rootDir, "runs");
    const ledgerDir = path.join(rootDir, "ledger");

    for (const dir of [rootDir, projectsDir, pipelinesDir, specsDir, holdoutDir, runsDir, ledgerDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const rendered = preset.render({
      factoryId: id,
      name: input.name,
      description: input.description,
      transportMode: input.transportMode,
    });
    fs.writeFileSync(configPath, rendered.factoryYaml, "utf8");
    for (const [pipelineId, yamlText] of Object.entries(rendered.pipelines)) {
      fs.writeFileSync(path.join(pipelinesDir, `${pipelineId}.yaml`), yamlText, "utf8");
    }

    // Validate generated config immediately so preset regressions fail fast.
    const cfg = loadFactoryConfig(configPath);
    const mergedTags = Array.from(
      new Set([...(input.tags ?? []), "managed", `preset:${preset.summary.id}`])
    );

    return {
      id,
      name: input.name?.trim() || cfg.metadata.name,
      description: input.description?.trim() || cfg.metadata.description,
      storageMode: "managed",
      preset: preset.summary.id,
      rootDir,
      configPath,
      specsDir,
      projectsDir,
      pipelinesDir,
      runsDir,
      tags: mergedTags,
      enabled: true,
      registeredAt: new Date().toISOString(),
    };
  }

  private ensureLoaded(): FactoryRegistryFile {
    if (!fs.existsSync(this.registryPath)) {
      const seeded: FactoryRegistryFile = {
        apiVersion: "software-factory/v1",
        kind: "FactoryRegistry",
        factories: [],
      };
      if (this.autoSeedDefaultFactory) {
        if (this.defaultBuiltinConfigPath) {
          let name = "personal-hq-software-factory";
          let description: string | undefined;
          try {
            const cfg = loadFactoryConfig(this.defaultBuiltinConfigPath);
            name = cfg.metadata.name;
            description = cfg.metadata.description;
          } catch {
            // Keep fallback metadata
          }
          const id = slugifyFactoryId(name);
          const rootDir = path.dirname(this.defaultBuiltinConfigPath);
          seeded.defaultFactoryId = id;
          seeded.factories.push({
            id,
            name,
            ...(description ? { description } : {}),
            storageMode: "external",
            rootDir,
            configPath: this.defaultBuiltinConfigPath,
            specsDir: path.join(rootDir, "specs"),
            projectsDir: path.join(rootDir, "projects"),
            pipelinesDir: path.join(rootDir, "pipelines"),
            tags: ["default", "external"],
            enabled: true,
            registeredAt: new Date().toISOString(),
          });
        } else if (!fs.existsSync(path.join(this.factoriesDir, DEFAULT_OFFICIAL_PRESET_ID))) {
          // Materialize an editable local copy of the official preset inside ~/.software-factory/factories/software-dev/
          // so global npm installations NEVER attempt to write runs/ inside node_modules.
          const entry = this.materializeManagedFactoryFiles({
            id: DEFAULT_OFFICIAL_PRESET_ID,
            name: "Official Software R&D Factory",
            preset: DEFAULT_OFFICIAL_PRESET_ID,
            tags: ["default", "official"],
            overwrite: true,
          });
          seeded.defaultFactoryId = entry.id;
          seeded.factories.push(entry);
        }
      }
      this.save(seeded);
      return seeded;
    }

    const raw = fs.readFileSync(this.registryPath, "utf8");
    const parsed = (parseYaml(raw) ?? {}) as Partial<FactoryRegistryFile>;
    const factories = Array.isArray(parsed.factories) ? parsed.factories : [];
    return {
      apiVersion: "software-factory/v1",
      kind: "FactoryRegistry",
      defaultFactoryId: parsed.defaultFactoryId,
      factories,
    };
  }

  private save(reg: FactoryRegistryFile): void {
    fs.mkdirSync(this.homeDir, { recursive: true });
    const tmp = `${this.registryPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, stringifyYaml(reg), "utf8");
    fs.renameSync(tmp, this.registryPath);
  }

  listEntries(): FactoryRegistryEntry[] {
    return this.ensureLoaded().factories;
  }

  /** Only inspect direct children of this home. Do not load providers or follow project targets. */
  discover(): Array<{ id: string; projects: string[] }> {
    const registered = this.listEntries();
    const root = this.factoriesDir;
    if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
    const rows: Array<{ id: string; projects: string[] }> = [];
    for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
      const id = dir.name;
      if (!dir.isDirectory() || !FACTORY_ID_PATTERN.test(id)) continue;
      const file = path.join(root, id, "factory.yaml");
      if (registered.some(f => f.id === id || path.resolve(f.configPath) === file)) continue;
      try {
        if (!validateFactoryConfig(localMetadata(file)).valid) continue;
        const projectsDir = path.join(root, id, "projects");
        if (!fs.lstatSync(projectsDir, { throwIfNoEntry: false })?.isDirectory()) continue;
        const projects = new Set<string>();
        for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
          if (!entry.isFile() || !/\.(?:ya?ml|json)$/.test(entry.name)) continue;
          const { project } = validateProjectConfig(localMetadata(path.join(projectsDir, entry.name)));
          if (project?.metadata.id === path.parse(entry.name).name) projects.add(project.metadata.id);
        }
        if (projects.size) rows.push({ id, projects: [...projects].sort() });
      } catch {
        // A partially written local factory must not hide other candidates.
      }
    }
    return rows.sort((a, b) => a.id.localeCompare(b.id));
  }

  getDefaultFactoryId(): string | undefined {
    const reg = this.ensureLoaded();
    if (reg.defaultFactoryId && reg.factories.some((f) => f.id === reg.defaultFactoryId)) {
      return reg.defaultFactoryId;
    }
    return reg.factories[0]?.id;
  }

  getEntry(id: string): FactoryRegistryEntry | undefined {
    return this.ensureLoaded().factories.find((f) => f.id === id);
  }

  findByConfigPath(configPath: string): FactoryRegistryEntry | undefined {
    const norm = path.resolve(configPath).toLowerCase();
    return this.ensureLoaded().factories.find((f) => path.resolve(f.configPath).toLowerCase() === norm);
  }

  register(input: RegisterFactoryInput): FactoryRegistryEntry {
    const absConfig = path.resolve(input.configPath);
    if (!fs.existsSync(absConfig)) {
      throw new Error(`Factory config file does not exist: ${absConfig}`);
    }
    const cfg = loadFactoryConfig(absConfig);
    const id = input.id ? input.id.trim() : slugifyFactoryId(cfg.metadata.name);
    if (!FACTORY_ID_PATTERN.test(id)) {
      throw new Error(`Invalid factory id '${id}'. Must match /^[a-z0-9][a-z0-9-_]{1,63}$/.`);
    }

    const reg = this.ensureLoaded();
    const existingIdx = reg.factories.findIndex((f) => f.id === id);
    const rootDir = path.dirname(absConfig);
    const prev = existingIdx >= 0 ? reg.factories[existingIdx]! : undefined;
    const entry: FactoryRegistryEntry = {
      id,
      name: input.name?.trim() || cfg.metadata.name,
      description: input.description ?? cfg.metadata.description,
      storageMode: prev?.storageMode ?? (absConfig === path.join(this.factoriesDir, id, "factory.yaml") ? "managed" : "external"),
      ...(prev?.preset ? { preset: prev.preset } : {}),
      rootDir,
      configPath: absConfig,
      specsDir: input.specsDir
        ? path.resolve(input.specsDir)
        : prev?.specsDir ?? path.join(rootDir, "specs"),
      projectsDir: input.projectsDir
        ? path.resolve(input.projectsDir)
        : prev?.projectsDir ?? path.join(rootDir, "projects"),
      pipelinesDir: input.pipelinesDir
        ? path.resolve(input.pipelinesDir)
        : prev?.pipelinesDir ?? path.join(rootDir, "pipelines"),
      ...(input.runsDir
        ? { runsDir: path.resolve(input.runsDir) }
        : prev?.runsDir
          ? { runsDir: prev.runsDir }
          : {}),
      tags: input.tags ?? (prev ? prev.tags : []),
      enabled: input.enabled ?? true,
      registeredAt: prev ? prev.registeredAt : new Date().toISOString(),
    };

    if (existingIdx >= 0) {
      reg.factories[existingIdx] = entry;
    } else {
      reg.factories.push(entry);
    }
    if (input.setDefault || !reg.defaultFactoryId) {
      reg.defaultFactoryId = id;
    }
    this.save(reg);
    return entry;
  }

  createManaged(input: CreateManagedFactoryInput): FactoryRegistryEntry {
    const reg = this.ensureLoaded();
    const id = input.id.trim();
    if (!input.overwrite && reg.factories.some((f) => f.id === id)) {
      throw new Error(`Factory '${id}' is already registered.`);
    }
    const entry = this.materializeManagedFactoryFiles(input);
    const existingIdx = reg.factories.findIndex((f) => f.id === entry.id);
    if (existingIdx >= 0) {
      reg.factories[existingIdx] = entry;
    } else {
      reg.factories.push(entry);
    }
    if (input.setDefault || !reg.defaultFactoryId) {
      reg.defaultFactoryId = entry.id;
    }
    this.save(reg);
    return entry;
  }

  setDefault(id: string): FactoryRegistryEntry {
    const reg = this.ensureLoaded();
    const entry = reg.factories.find((f) => f.id === id);
    if (!entry) {
      throw new Error(`Factory not found: ${id}`);
    }
    reg.defaultFactoryId = entry.id;
    this.save(reg);
    return entry;
  }

  unregister(id: string): boolean {
    const reg = this.ensureLoaded();
    const idx = reg.factories.findIndex((f) => f.id === id);
    if (idx < 0) return false;
    reg.factories.splice(idx, 1);
    if (reg.defaultFactoryId === id) {
      reg.defaultFactoryId = reg.factories[0]?.id;
    }
    this.save(reg);
    return true;
  }
}
