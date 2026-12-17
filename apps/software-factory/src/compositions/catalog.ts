import fs from "node:fs";
import path from "node:path";
import { parseDocument } from "yaml";
import { validId } from "../onboarding/model.js";
import type { ProjectConfig } from "../types.js";
import { definitionOrder, flowDigest, validateDefinition, type DefinitionNode, type FlowCatalogItem, type PipelineDefinition } from "./definition.js";
import { FlowError } from "./types.js";

function verification(project: ProjectConfig): PipelineDefinition | undefined {
  const nodes: DefinitionNode[] = [];
  const ids = new Map<string, string>();
  for (const layer of ["deterministic", "holdout"] as const) {
    for (const check of project.requiredGates?.[layer] ?? []) {
      const key = layer + ":" + check.name;
      if (ids.has(key)) continue;
      const id = layer === "deterministic" && validId(check.name) && !check.name.includes(".") &&
        !Object.hasOwn(Object.prototype, check.name) && check.name !== "input" ? check.name :
        (layer === "holdout" ? "holdout-" : "check-") + flowDigest(key).slice(0, 16);
      const needs = ("requires" in check ? check.requires ?? [] : []).map(name => {
        const dependency = ids.get("deterministic:" + name);
        if (!dependency) throw new FlowError("INVALID_GATE", "Missing earlier required check for " + id);
        return dependency;
      });
      ids.set(key, id);
      nodes.push({ id, op: "check", check: check.name, layer, needs });
    }
  }
  if (!nodes.length) return;
  return {
    apiVersion: "software-factory/v2", kind: "PipelineDefinition", id: "verify-only",
    revision: 1, level: "component", nodes,
  };
}

function readDirectory(root: string, segments: string[]): unknown[] {
  let dir = root;
  for (const segment of segments) {
    dir = path.join(dir, segment);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return [];
    if (!stat.isDirectory()) throw new FlowError("INVALID_CATALOG", "Expected a real composition directory");
  }
  return fs.readdirSync(dir).sort().filter(file => /\.(ya?ml|json)$/i.test(file)).map(file => {
    const filename = path.join(dir, file);
    const stat = fs.lstatSync(filename);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new FlowError("INVALID_CATALOG", "Invalid composition file");
    try {
      const raw = fs.readFileSync(filename, "utf8");
      if (/\.json$/i.test(file)) JSON.parse(raw);
      const document = parseDocument(raw, { prettyErrors: false });
      if (document.errors.length || document.warnings.length) throw new Error();
      return document.toJS({ maxAliasCount: 0 });
    } catch {
      throw new FlowError("INVALID_DEFINITION", "Malformed composition file");
    }
  });
}

export function loadCatalog(factoryDir: string, projectId: string, project: ProjectConfig): FlowCatalogItem[] {
  if (!validId(projectId) || project.metadata.id !== projectId) throw new FlowError("INVALID_SCOPE", "Invalid composition scope");
  const items = new Map<string, FlowCatalogItem>();
  function add(namespace: string, raw: unknown, builtin = false) {
    validateDefinition(raw);
    definitionOrder(raw);
    const ref = namespace + "/" + raw.id + "@" + raw.revision;
    if (ref === "project/verify-only@1" && !builtin) throw new FlowError("REVISION_CONFLICT", "Reserved verification reference");
    const digest = flowDigest(raw);
    const prior = items.get(ref);
    if (prior && prior.digest !== digest) throw new FlowError("REVISION_CONFLICT", "Conflicting definitions for " + ref);
    items.set(ref, { ref, digest, definition: raw, referencedBy: [] });
  }
  try {
    const builtin = verification(project);
    if (builtin) add("project", builtin, true);
    for (const raw of readDirectory(factoryDir, ["compositions", "shared"])) add("shared", raw);
    for (const raw of readDirectory(factoryDir, ["compositions", "projects", projectId])) add("project", raw);
  } catch (error) {
    if (error instanceof FlowError) throw error;
    const reason = error instanceof Error && !("code" in error) ? error.message : "Cannot read composition catalog";
    throw new FlowError("INVALID_DEFINITION", reason);
  }
  for (const item of items.values()) {
    const refs = new Set(item.definition.nodes.flatMap(node => "uses" in node ? [node.uses] : []));
    for (const ref of refs) items.get(ref)?.referencedBy?.push(item.ref);
  }
  return [...items.values()];
}

export function diffDefinitions(before: FlowCatalogItem, after: FlowCatalogItem) {
  const left = new Map(before.definition.nodes.map(n => [n.id, n]));
  const right = new Map(after.definition.nodes.map(n => [n.id, n]));
  return {
    from: before.ref, to: after.ref,
    added: [...right.keys()].filter(id => !left.has(id)),
    removed: [...left.keys()].filter(id => !right.has(id)),
    changed: [...left.keys()].filter(id => right.has(id) && flowDigest(left.get(id)) !== flowDigest(right.get(id))),
    inputsChanged: flowDigest(before.definition.inputs ?? {}) !== flowDigest(after.definition.inputs ?? {}),
    outputsChanged: flowDigest(before.definition.outputs ?? {}) !== flowDigest(after.definition.outputs ?? {}),
    affected: before.referencedBy ?? [],
  };
}
