import { createHash } from "node:crypto";
import { assertNoSecretLeak } from "../decision/protocols.js";
import { validId } from "../onboarding/model.js";
import { validateDag } from "../parallel/dag.js";
import { safeTraceId } from "../trace/model.js";

type Ports = Record<string, string>;
export type DefinitionNode = { id: string; needs?: string[] } & (
  | { uses: string; with?: Ports }
  | { op: "check"; check: string; layer?: "deterministic" | "holdout" }
  | { op: "observe"; capability: string; with?: Ports; outputs?: Ports; when?: { input: string; equals: string } }
  | { op: "session.v1"; pipeline: string }
  | { op: "join" }
);

export interface PipelineDefinition {
  apiVersion: "software-factory/v2";
  kind: "PipelineDefinition";
  id: string;
  revision: number;
  level: "entry" | "component";
  inputs?: Ports;
  outputs?: Ports;
  nodes: DefinitionNode[];
  expiresAt?: string;
}

export interface FlowCatalogItem {
  ref: string;
  digest: string;
  definition: PipelineDefinition;
  referencedBy?: string[];
}

export const MAX_FLOW_NODES = 256;

export function shape(value: unknown, path: string, keys?: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new Error(path + " must be an object");
  }
  if (keys && Object.keys(value).some(key => !keys.includes(key))) throw new Error(path + " contains an unsupported field");
}

export function opaqueRef(value: unknown): value is string {
  return validId(value) && safeTraceId(value) === value;
}

function name(value: unknown): value is string {
  return opaqueRef(value) && !value.includes(".") && !Object.hasOwn(Object.prototype, value);
}

export function portName(value: string): boolean {
  return name(value) && !/^(?:api[_-]?key|password|secret|token|authorization|cookie)$/i.test(value);
}

export function flowRef(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^(shared|project)\/([^@]+)@([1-9]\d*)$/.exec(value);
  return !!match && name(match[2]) && Number.isSafeInteger(Number(match[3]));
}

export function ports(value: unknown, path: string, reference: boolean) {
  if (value === undefined) return;
  shape(value, path);
  for (const [key, item] of Object.entries(value)) {
    if (!portName(key) || typeof item !== "string" ||
        (reference ? item.split(".").length !== 2 || !item.split(".").every(name) : !name(item))) {
      throw new Error(path + " contains an invalid port or reference");
    }
  }
}

export function definitionOrder(definition: PipelineDefinition): string[] {
  const graph = validateDag(definition.nodes.map(n => ({ id: n.id, dependsOn: n.needs ?? [] })));
  if (graph.valid) return graph.topoOrder;
  if (!graph.cycle) throw new Error(definition.id + ": " + graph.errors.join(", "));

  // The shared DAG validator returns the first cycle. Narrow it to the shortest conflict for the author.
  const needs = new Map(definition.nodes.map(n => [n.id, n.needs ?? []]));
  let shortest = graph.cycle;
  for (const start of needs.keys()) {
    const paths = new Map([[start, [start]]]);
    for (const [id, path] of paths) {
      if (path.length + 1 >= shortest.length) break;
      for (const next of needs.get(id) ?? []) {
        if (next === start) shortest = [...path, start];
        else if (!paths.has(next)) paths.set(next, [...path, next]);
      }
    }
  }
  throw new Error(definition.id + ": Cycle detected in DAG: " + shortest.join(" -> "));
}

export function validateDefinition(value: unknown): asserts value is PipelineDefinition {
  shape(value, "PipelineDefinition", ["apiVersion", "kind", "id", "revision", "level", "inputs", "outputs", "nodes", "expiresAt"]);
  if (value.apiVersion !== "software-factory/v2" || value.kind !== "PipelineDefinition" ||
      !name(value.id) || !Number.isSafeInteger(value.revision) || Number(value.revision) < 1 ||
      (value.level !== "entry" && value.level !== "component")) throw new Error("Invalid PipelineDefinition identity or revision");
  if (value.expiresAt !== undefined && (typeof value.expiresAt !== "string" ||
      !/T.*(Z|[+-]\d\d:\d\d)$/.test(value.expiresAt) || !Number.isFinite(Date.parse(value.expiresAt)))) {
    throw new Error(value.id + ": invalid expiresAt");
  }
  ports(value.inputs, value.id + ".inputs", false);
  ports(value.outputs, value.id + ".outputs", true);
  if (!Array.isArray(value.nodes) || !value.nodes.length || value.nodes.length > MAX_FLOW_NODES) {
    throw new Error(value.id + ": invalid node count");
  }
  for (const [index, node] of value.nodes.entries()) {
    const where = value.id + ".nodes[" + index + "]";
    shape(node, where);
    if (!name(node.id) || node.id === "input") throw new Error(where + ": invalid node id");
    const path = value.id + "/" + node.id;
    const keys = ["id", "needs"];
    if (node.needs !== undefined && (!Array.isArray(node.needs) || !node.needs.every(name) ||
        new Set(node.needs).size !== node.needs.length)) throw new Error(path + ": invalid needs");
    if ("uses" in node) {
      shape(node, path, [...keys, "uses", "with"]);
      if (!flowRef(node.uses)) throw new Error(path + ": expected a pinned shared/ or project/ reference");
    } else if (node.op === "observe") {
      shape(node, path, [...keys, "op", "capability", "with", "outputs", "when"]);
      if (node.when !== undefined) {
        shape(node.when, path + ".when", ["input", "equals"]);
        const { input, equals } = node.when;
        if (typeof input !== "string" || !input.startsWith("input.") || !portName(input.slice(6)) || !opaqueRef(equals)) {
          throw new Error(path + ": expected a condition on an input port and a literal comparison value");
        }
      }
      if (!opaqueRef(node.capability)) throw new Error(path + ": invalid capability");
      ports(node.outputs, path + ".outputs", false);
    } else if (node.op === "session.v1") {
      shape(node, path, [...keys, "op", "pipeline"]);
      if (!name(node.pipeline)) throw new Error(path + ": expected a registered pipeline ID");
    } else if (node.op === "check") {
      shape(node, path, [...keys, "op", "check", "layer"]);
      if (typeof node.check !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N} _.:-]{0,127}$/u.test(node.check) ||
          safeTraceId(node.check.replaceAll(" ", "_")) !== node.check.replaceAll(" ", "_") ||
          (node.layer !== undefined && node.layer !== "deterministic" && node.layer !== "holdout")) {
        throw new Error(path + ": invalid project check");
      }
    } else if (node.op === "join") {
      shape(node, path, [...keys, "op"]);
      if (!Array.isArray(node.needs) || !node.needs.length) throw new Error(path + ": join needs dependencies");
    } else {
      throw new Error(path + ": unsupported operation");
    }
    ports(node.with, path + ".with", true);
  }
  assertNoSecretLeak(value);
}

// Mapping order in YAML is insignificant. Node and dependency arrays preserve author order.
export function flowDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value, (_, item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
  })).digest("hex");
}
