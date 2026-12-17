import { currentVersion } from "../engine/inputs.js";
import { validateDag } from "../parallel/dag.js";
import type { DeterministicCheck, HoldoutCheck, ProjectConfig } from "../types.js";
import { definitionOrder, flowDigest, flowRef, MAX_FLOW_NODES, opaqueRef, portName, ports, shape, validateDefinition, type FlowCatalogItem } from "./definition.js";
import { isFlowGoal, FlowError, type FlowCapability, type FlowGap, type FlowNode, type FlowPlan, type FlowRequest } from "./types.js";

export { flowDigest };

interface CompileOptions {
  request: FlowRequest;
  catalog: FlowCatalogItem[];
  project: ProjectConfig;
  capabilities: Record<string, FlowCapability>;
  policyDigest: string;
  candidateDigest?: string;
}

type Bindings = Record<string, { ref: string; type: string }>;
interface Expansion {
  exits: string[];
  outputs: Bindings;
}

export function selectFlowCheck(project: ProjectConfig, node: FlowNode): DeterministicCheck | HoldoutCheck {
  if (node.op !== "check" || !node.layer || !node.check) throw new FlowError("INVALID_GATE", "Expected a project check");
  const matches = [...project.requiredGates?.[node.layer] ?? [], ...project.defaults?.gates?.[node.layer] ?? []]
    .filter(check => check.name === node.check);
  const check = matches[0];
  if (!check || matches.some(other => flowDigest(other) !== flowDigest(check))) {
    throw new FlowError("INVALID_GATE", node.nodePath + ": unknown or conflicting project check");
  }
  return check;
}

export function validateRequest(request: FlowRequest, project: ProjectConfig) {
  try {
    shape(request, "request", ["factoryId", "projectId", "requirementId", "specId", "ref", "goal", "inputs"]);
    if (!opaqueRef(request.factoryId) || !opaqueRef(request.projectId) || project.metadata.id !== request.projectId ||
        !opaqueRef(request.requirementId) || (request.specId !== undefined && !opaqueRef(request.specId)) ||
        !flowRef(request.ref) || !isFlowGoal(request.goal)) {
      throw new Error();
    }
    if (request.inputs !== undefined) {
      shape(request.inputs, "inputs");
      if (Object.entries(request.inputs).some(([key, value]) => !portName(key) || !opaqueRef(value))) throw new Error();
    }
  } catch {
    throw new FlowError("INVALID_REQUEST", "Check the composition scope, goal, pinned revision and opaque input references.");
  }
}

function matchInputs(bindings: Bindings, expected: Record<string, string>, path: string) {
  if (Object.keys(bindings).length !== Object.keys(expected).length ||
      Object.entries(bindings).some(([key, port]) => expected[key] !== port.type)) {
    throw new FlowError("PORT_MISMATCH", path + ": input names or types do not match the contract");
  }
}

function references(bindings: Bindings) {
  return Object.fromEntries(Object.entries(bindings).map(([key, port]) => [key, port.ref]));
}

function conditionFor(
  nodePath: string, capability: string, when: { input: string; equals: string }, params: Bindings,
  request: FlowRequest, capabilities: Record<string, FlowCapability>,
): NonNullable<FlowNode["condition"]> {
  const host = Object.hasOwn(capabilities, capability) ? capabilities[capability] : undefined;
  if (host?.optional !== true || host.proves !== undefined ||
      Object.values(capabilities).some(other => other.requires?.includes(capability))) {
    throw new FlowError("INVALID_CONDITION", nodePath + ": only optional, non-required observations may have conditions");
  }
  const binding = params[when.input.slice(6)];
  if (!binding?.ref.startsWith("input.") || !["Boolean", "Enum"].includes(binding.type)) {
    throw new FlowError("INVALID_CONDITION", nodePath + ": expected a Boolean or Enum root input");
  }
  const input = binding.ref.slice(6);
  const actual = request.inputs?.[input];
  const allowed = binding.type === "Boolean" ? ["true", "false"] : host.enumValues;
  if (!Array.isArray(allowed) || !allowed.every(opaqueRef) || !allowed.includes(when.equals) ||
      (actual !== undefined && !allowed.includes(actual))) {
    throw new FlowError("INVALID_CONDITION", nodePath + ": invalid condition value or host enumeration");
  }
  const decision = actual === undefined ? "waiting" : actual === when.equals ? "apply" : "not_applicable";
  return { input, equals: when.equals, decision };
}

function compile({ request, catalog, project, capabilities, policyDigest, candidateDigest }: CompileOptions): FlowPlan {
  validateRequest(request, project);
  const items = new Map<string, FlowCatalogItem>();
  for (const item of catalog) {
    if (items.has(item.ref)) throw new FlowError("REVISION_CONFLICT", "Duplicate composition reference");
    items.set(item.ref, item);
  }
  const resolvedDefinitions: Record<string, string> = {};
  const bindingDigests: Record<string, string> = {};
  const checkDigests: Record<string, string> = {};
  const nodes: FlowNode[] = [];
  const gaps: FlowGap[] = [];
  const orders = new Map<string, string[]>();
  const proven = new Set<string>();

  function resolve(ref: string, caller?: string) {
    const item = items.get(ref);
    if (!item) throw new FlowError("DEFINITION_NOT_FOUND", (caller ?? "Root") + ": missing definition " + ref);
    const def = item.definition;
    if (!orders.has(ref)) {
      validateDefinition(def);
      if (!ref.endsWith("/" + def.id + "@" + def.revision) || item.digest !== flowDigest(def)) {
        throw new FlowError("REVISION_CONFLICT", "Content does not match pinned revision " + ref);
      }
      if (def.expiresAt && Date.parse(def.expiresAt) <= Date.now()) {
        throw new FlowError("DEFINITION_STALE", "Expired definition " + ref);
      }
      if (def.nodes.some(node => "uses" in node && node.uses === ref)) {
        throw new FlowError("REFERENCE_CYCLE", "Reference cycle: " + ref + " -> " + ref);
      }
      orders.set(ref, definitionOrder(def));
      resolvedDefinitions[ref] = item.digest;
    }
    if (caller) {
      if (def.nodes.some(node => "uses" in node && node.uses === request.ref)) {
        throw new FlowError("REFERENCE_CYCLE", "Reference cycle: " + request.ref + " -> " + ref + " -> " + request.ref);
      }
      if (def.level !== "component" || def.nodes.some(node => "uses" in node)) {
        throw new FlowError("REFERENCE_DEPTH", caller + ": expected an atomic component at " + ref);
      }
    }
    return def;
  }

  function expand(ref: string, prefix: string, params: Bindings, incoming: string[]): Expansion {
    const def = resolve(ref, prefix);
    matchInputs(params, def.inputs ?? {}, prefix || ref);
    const children = new Map<string, Expansion>();
    const used = new Set(def.nodes.flatMap(node => node.needs ?? []));
    const byId = new Map(def.nodes.map(node => [node.id, node]));

    function bind(fields: Record<string, string> = {}, path: string, needs?: string[]): Bindings {
      return Object.fromEntries(Object.entries(fields).map(([key, source]) => {
        const [from, output] = source.split(".") as [string, string];
        if (needs && from !== "input" && !needs.includes(from)) {
          throw new FlowError("MISSING_DEPENDENCY", path + ": output " + source + " requires a direct dependency");
        }
        const binding = needs && from === "input" ? params[output] : children.get(from)?.outputs[output];
        if (!binding) throw new FlowError("UNKNOWN_PORT", path + ": unknown port " + source);
        return [key, binding];
      }));
    }

    for (const id of orders.get(ref)!) {
      const node = byId.get(id)!;
      const nodePath = prefix + id;
      const deps = node.needs ?? [];
      const needs = deps.length ? [...new Set(deps.flatMap(dep => children.get(dep)!.exits))] : [...incoming];
      const bindings = bind("with" in node ? node.with : undefined, nodePath, deps);
      if ("uses" in node) {
        if (def.level !== "entry" || (ref.startsWith("shared/") && node.uses.startsWith("project/"))) {
          throw new FlowError("INVALID_REFERENCE", nodePath + ": invalid nesting or private project reference");
        }
        children.set(id, expand(node.uses, nodePath + "/", bindings, needs));
        continue;
      }
      if (nodes.length >= MAX_FLOW_NODES) throw new FlowError("NODE_LIMIT", nodePath + ": expanded node limit exceeded");
      const leaf: FlowNode = {
        nodePath, needs, op: node.op, definitionRef: ref, with: references(bindings), outputs: {}, required: true,
      };
      if (node.op === "session.v1") {
        if (request.goal !== "develop" || !request.specId || nodes.some(n => n.op === "session.v1")) {
          throw new FlowError("INVALID_SESSION", "Development requires exactly one explicitly bound work order.");
        }
        leaf.pipeline = node.pipeline;
        leaf.outputs = { receipt: "SessionReceipt" };
      } else if (node.op === "check") {
        leaf.check = node.check;
        leaf.layer = node.layer ?? "deterministic";
        const check = selectFlowCheck(project, leaf);
        checkDigests[nodePath] = flowDigest(check);
        leaf.inputs = [...check.inputs ?? []];
        for (const input of leaf.inputs) {
          if (!opaqueRef(input) || !Object.hasOwn(project.externalInputs ?? {}, input)) {
            throw new FlowError("UNKNOWN_INPUT", nodePath + ": undeclared project input");
          }
          const source = project.externalInputs![input]!;
          if (!currentVersion(source)) gaps.push({
            nodePath, code: "INPUT_MISSING", input, owner: opaqueRef(source.owner) ? source.owner : "project",
            nextAction: "Provide a current project input",
          });
        }
      } else if (node.op === "observe") {
        const capability = node.capability;
        const host = Object.hasOwn(capabilities, capability) ? capabilities[capability] : undefined;
        leaf.capability = capability;
        if (node.when) {
          leaf.condition = conditionFor(nodePath, capability, node.when, params, request, capabilities);
          leaf.required = leaf.condition.decision !== "not_applicable";
        }
        if (host) {
          const { available, ...contract } = host;
          ports(host.inputs, nodePath + ".inputs", false);
          ports(host.outputs, nodePath + ".outputs", false);
          matchInputs(bindings, host.inputs, nodePath);
          if (node.outputs && flowDigest(node.outputs) !== flowDigest(host.outputs)) {
            throw new FlowError("PORT_MISMATCH", nodePath + ": output contract mismatch");
          }
          if (host.milestone) leaf.milestone = host.milestone;
          bindingDigests[capability] = flowDigest(contract);
          if (host.proves) proven.add(host.proves);
        }
        leaf.outputs = { ...host?.outputs ?? node.outputs };
        if (leaf.required && host?.available !== true) gaps.push({
          code: "CAPABILITY_MISSING", nodePath, owner: opaqueRef(host?.owner) ? host.owner : "project",
          nextAction: "Bind an available read-only host for " + capability,
        });
        const sources = new Set(leaf.required ? Object.values(leaf.with) : []);
        if (leaf.condition?.decision === "waiting") sources.add("input." + leaf.condition.input);
        for (const source of sources) {
          const input = source.slice("input.".length);
          if (source.startsWith("input.") && !Object.hasOwn(request.inputs ?? {}, input)) {
            gaps.push({ code: "INPUT_MISSING", nodePath, input, owner: "requester", nextAction: "Provide the required input reference" });
          }
        }
      }
      nodes.push(leaf);
      const outputs = Object.fromEntries(Object.entries(leaf.outputs).map(([key, type]) => [key, { type, ref: nodePath + "." + key }]));
      // A conditional output is unsafe to consume even when today's input selects the node.
      children.set(id, { exits: [nodePath], outputs: leaf.condition ? {} : outputs });
    }
    const consumed = new Set(def.nodes.flatMap(n => "with" in n ? Object.values(n.with ?? {}) : []));
    for (const node of def.nodes) if ("when" in node && node.when) consumed.add(node.when.input);
    for (const key of Object.keys(params)) {
      if (!consumed.has("input." + key)) throw new FlowError("UNUSED_INPUT", ref + ": unused input " + key);
    }
    return {
      exits: [...children].flatMap(([id, child]) => used.has(id) ? [] : child.exits),
      outputs: bind(def.outputs, ref),
    };
  }

  const root = resolve(request.ref);
  if (Object.keys(request.inputs ?? {}).some(key => !Object.hasOwn(root.inputs ?? {}, key))) {
    throw new FlowError("UNKNOWN_INPUT", "Undeclared composition input");
  }
  const params = Object.fromEntries(Object.entries(root.inputs ?? {}).map(([key, type]) => [key, { type, ref: "input." + key }]));
  const outputs = references(expand(request.ref, "", params, []).outputs);
  const graph = validateDag(nodes.map(node => ({ id: node.nodePath, dependsOn: node.needs })));
  if (!graph.valid) throw new FlowError("INVALID_DAG", graph.errors.join(", "));
  if (request.goal === "develop") {
    if (!nodes.some(n => n.op === "session.v1") || nodes.some(n => n.op === "check")) {
      throw new FlowError("INVALID_SESSION", "The bound session must own its verification suite.");
    }
  } else if (request.goal !== "inspect" && (request.goal === "verify" || nodes.some(node => node.op === "check"))) {
    validateChecks(nodes, project);
  }
  validatePrerequisites(nodes, project, capabilities);
  if (request.goal !== "inspect" && request.goal !== "verify" && request.goal !== "develop" && !proven.has(request.goal)) {
    const missing = nodes.find(n => n.capability && !Object.hasOwn(capabilities, n.capability));
    if (!missing) throw new FlowError("GOAL_UNPROVEN", "No host can prove the requested goal");
    gaps.push({ code: "GOAL_UNPROVEN", nodePath: missing.nodePath, owner: "project", nextAction: "Bind a host that proves the requested goal" });
  }
  const plan = {
    request: structuredClone(request), policyDigest, candidateDigest, resolvedDefinitions,
    bindingDigests, checkDigests, nodes, outputs, gaps,
  };
  return { ...plan, planDigest: flowDigest(plan) };
}

function validateChecks(nodes: FlowNode[], project: ProjectConfig) {
  if (!nodes.some(node => node.op === "check")) throw new FlowError("MISSING_GATE", "Verification needs project checks");
  for (const layer of ["deterministic", "holdout"] as const) {
    for (const check of project.requiredGates?.[layer] ?? []) {
      if (!nodes.some(node => node.layer === layer && node.check === check.name)) {
        throw new FlowError("MISSING_GATE", "Missing project requiredGates." + layer + " check");
      }
    }
  }
}

function validatePrerequisites(nodes: FlowNode[], project: ProjectConfig, capabilities: Record<string, FlowCapability>) {
  const ancestors = new Map<string, Set<string>>();
  for (const node of nodes) {
    const prior = new Set(node.needs.flatMap(dep => [...ancestors.get(dep)!]));
    if (node.layer === "deterministic") {
      const check = selectFlowCheck(project, node) as DeterministicCheck;
      if (check.requires?.some(name => !prior.has("check:" + name))) {
        throw new FlowError("MISSING_GATE", node.nodePath + ": missing project check prerequisite");
      }
      prior.add("check:" + check.name);
    } else if (node.capability) {
      const host = Object.hasOwn(capabilities, node.capability) ? capabilities[node.capability] : undefined;
      const requires = host?.requires === undefined ? [] : host.requires;
      if (!Array.isArray(requires) || !requires.every(opaqueRef)) {
        throw new FlowError("INVALID_CAPABILITY", node.nodePath + ": invalid host prerequisites");
      }
      const missing = requires.find(name => !prior.has("observe:" + name));
      if (missing) throw new FlowError("MISSING_CAPABILITY_DEPENDENCY", node.nodePath + ": missing upstream capability " + missing);
      prior.add("observe:" + node.capability);
    }
    ancestors.set(node.nodePath, prior);
  }
}

export function compileFlow(options: CompileOptions): FlowPlan {
  try {
    return compile(options);
  } catch (error) {
    if (error instanceof FlowError) throw error;
    throw new FlowError("INVALID_DEFINITION", error instanceof Error ? error.message : "Invalid composition");
  }
}
