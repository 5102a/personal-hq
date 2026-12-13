import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { loadFactoryConfig } from "../config/loader.js";
import type { FactoryRegistryEntry, FactoryRegistryFile } from "../types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FACTORY_ID_PATTERN = /^[a-z0-9][a-z0-9-_]{1,63}$/;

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
  tags?: string[];
  enabled?: boolean;
  setDefault?: boolean;
}

export class FactoryRegistryStore {
  readonly homeDir: string;
  readonly registryPath: string;
  private readonly defaultBuiltinConfigPath?: string;

  constructor(opts?: {
    homeDir?: string;
    autoSeedDefaultFactory?: boolean;
    defaultConfigPath?: string;
  }) {
    this.homeDir = path.resolve(opts?.homeDir ?? defaultFactoryHomeDir());
    this.registryPath = path.join(this.homeDir, "registry.yaml");
    if (opts?.autoSeedDefaultFactory !== false) {
      const candidate = opts?.defaultConfigPath ?? path.join(findPackageRoot(), "factory.yaml");
      if (fs.existsSync(candidate)) {
        this.defaultBuiltinConfigPath = path.resolve(candidate);
      }
    }
  }

  private ensureLoaded(): FactoryRegistryFile {
    if (!fs.existsSync(this.registryPath)) {
      const seeded: FactoryRegistryFile = {
        apiVersion: "software-factory/v1",
        kind: "FactoryRegistry",
        factories: [],
      };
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
        seeded.defaultFactoryId = id;
        seeded.factories.push({
          id,
          name,
          ...(description ? { description } : {}),
          configPath: this.defaultBuiltinConfigPath,
          specsDir: path.join(path.dirname(this.defaultBuiltinConfigPath), "specs"),
          tags: ["default", "local"],
          enabled: true,
          registeredAt: new Date().toISOString(),
        });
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
    const entry: FactoryRegistryEntry = {
      id,
      name: input.name?.trim() || cfg.metadata.name,
      description: input.description ?? cfg.metadata.description,
      configPath: absConfig,
      specsDir: input.specsDir
        ? path.resolve(input.specsDir)
        : path.join(path.dirname(absConfig), "specs"),
      tags: input.tags ?? (existingIdx >= 0 ? reg.factories[existingIdx]!.tags : []),
      enabled: input.enabled ?? true,
      registeredAt:
        existingIdx >= 0 ? reg.factories[existingIdx]!.registeredAt : new Date().toISOString(),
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
