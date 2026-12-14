import { digest } from "../state/actions.js";
import { discover } from "./discover.js";
import {
  validId, kinds, validateTraces,
  type DeliverySource, type DeliveryTrace, type DeliveryTree, type MappedNode, type NodeProposal, type OnboardOptions,
} from "./model.js";
import { compareTrace, replayDelivery } from "./replay.js";

function propose(sources: DeliverySource[], history: DeliveryTrace[], gaps: Set<string>) {
  const positions = history.map(t => new Map(t.events.map((e, i) => [e.step, i])));
  const nodes = new Map<string, NodeProposal>();
  const aliases = new Map<string, string>();
  for (const s of sources) {
    if (!s.step || !s.kind) continue;
    const node = nodes.get(s.step) ?? {
      id: s.step, kind: s.kind, requires: [], sources: [], environment: s.environment,
    } satisfies NodeProposal;
    node.environment ??= s.environment;
    node.sources.push(s.ref);
    aliases.set(s.ref, node.id);
    nodes.set(node.id, node);
  }
  const defined = new Set<string>();
  for (const s of sources) {
    if (!s.step || !s.after || !nodes.has(s.step)) continue;
    // A sample's serial timestamps must not linearize parallel CI jobs.
    if (s.type === "history" && defined.has(s.step)) continue;
    if (s.type !== "history") defined.add(s.step);
    const node = nodes.get(s.step)!;
    for (const ref of s.after) {
      const parent = aliases.get(ref);
      if (!parent || parent === node.id || node.requires.includes(parent)) continue;
      if (s.type === "history" && positions.some(order => order.has(parent) && order.has(node.id) &&
          order.get(parent)! > order.get(node.id)!)) {
        gaps.add("ambiguous-history-order:" + [node.id, parent].sort().join("/"));
        continue;
      }
      node.requires.push(parent);
    }
  }
  return [...nodes.values()];
}

function bind(node: NodeProposal, facts: DeliverySource[]): MappedNode {
  const checks = facts.flatMap(s => s.check ?? []);
  const { id, kind, requires, sources, environment } = node;
  const human = kind === "approval" || facts.some(f => f.kind === "approval");
  return {
    id, kind: human ? "approval" : kind, requires, sources, ...(environment ? { environment } : {}),
    checks,
    versioned: Boolean(environment) || kind === "live" || kind === "delivery" || facts.some(f => f.versioned),
    binding: human ? "human"
      : facts.some(f => f.type === "project") ? "project-policy"
      : checks.length ? "local-check"
      : kind === "verification" ? "unresolved" : "host-adapter",
    executor: human ? "human" : checks.length || kind === "verification" ? "project"
      : kind === "resource" || kind === "work_order" ? "host" : "platform",
    confirm: human ? "human" : "evidence",
    observe: human ? "approved" : kind === "delivery" ? "delivered" : kind === "live" ? "live" : "passed",
    onFailure: "hold",
  };
}

function assemble(proposals: NodeProposal[], sources: DeliverySource[], gaps: Set<string>) {
  if (!Array.isArray(proposals) || proposals.length > sources.length) throw new Error("Invalid mapping proposal");
  const byRef = new Map(sources.map(s => [s.ref, s]));
  const byId = new Map<string, MappedNode>();
  const assignment = new Map<string, string>();
  const validList = (list: unknown) => Array.isArray(list) && list.every(validId)
    && new Set(list).size === list.length;
  for (const n of proposals) {
    if (!n || !validId(n.id) || byId.has(n.id) || !kinds.includes(n.kind) ||
        !validList(n.requires) || !validList(n.sources) || !n.sources.length ||
        (n.environment !== undefined && !validId(n.environment)) ||
        Object.keys(n).some(k => !["id","kind","requires","environment","sources"].includes(k))) {
      throw new Error("Invalid or duplicate proposed node");
    }
    for (const ref of n.sources) {
      const s = byRef.get(ref);
      if (!s || assignment.has(ref)) throw new Error("Invalid or reused source reference");
      assignment.set(ref, n.id);
      if (s.kind && s.kind !== n.kind) gaps.add("conflicting-kind:" + ref);
      if (s.environment && s.environment !== n.environment) gaps.add("conflicting-environment:" + ref);
      if (s.type === "history" && n.id !== s.step) gaps.add("conflicting-history:" + ref);
    }
    byId.set(n.id, bind(n, n.sources.map(ref => byRef.get(ref)!)));
  }
  const ordered: MappedNode[] = [];
  const visiting = new Set<string>();
  const ancestors = new Map<string, Set<string>>();
  function visit(id: string): Set<string> {
    const prior = ancestors.get(id);
    if (prior) return prior;
    const node = byId.get(id);
    if (!node) throw new Error("Unknown prerequisite in execution tree");
    if (visiting.has(id)) throw new Error("Cyclic execution tree");
    visiting.add(id);
    const parents = new Set(node.requires);
    for (const parent of node.requires) for (const ancestor of visit(parent)) parents.add(ancestor);
    visiting.delete(id);
    ancestors.set(id, parents);
    ordered.push(node);
    return parents;
  }
  for (const id of byId.keys()) visit(id);
  for (const s of sources) {
    const id = assignment.get(s.ref);
    if (!id) { gaps.add("unmapped:" + s.ref); continue; }
    if (s.type === "history") continue;
    for (const ref of s.after ?? []) {
      const parent = assignment.get(ref);
      if (parent && !ancestors.get(id)!.has(parent)) gaps.add("conflicting-order:" + s.ref);
    }
  }
  if (!ordered.length) gaps.add("empty-tree");
  return ordered;
}

export async function onboardProject(options: OnboardOptions) {
  const history = options.history ?? [];
  const ids = validateTraces(history);
  const replay = options.replay ?? [];
  for (const id of validateTraces(replay)) if (ids.has(id)) throw new Error("Discovery/replay overlap");
  const { sources, checks, gaps, sourceDigest } = discover(options);
  const draft = propose(sources, history, gaps);
  const proposal = options.agent ? await options.agent(structuredClone({ sources, draft })) : { nodes: draft };
  const nodes = assemble(proposal?.nodes, sources, gaps);
  for (const [index, trace] of history.entries()) {
    for (const issue of compareTrace(nodes, trace).issues) {
      gaps.add(`history-${issue.code}:${index + 1}:${issue.step}`);
    }
  }
  const order = new Map(nodes.flatMap(n => n.checks).map((name, index) => [name, index]));
  checks.sort((a, b) => (order.get(a.name) ?? order.size) - (order.get(b.name) ?? order.size));
  const body: Omit<DeliveryTree, "digest"> = {
    kind: "DeliveryTreeDraft", mapper: options.agent ? "agent" : "offline", referenceIds: [...ids],
    sources: sources.map(({ hint, ...source }) => source),
    nodes, checks, gaps: [...gaps], sourceDigest,
  };
  const tree = { ...body, digest: digest(body) };
  return { tree, replay: replayDelivery(tree, replay) };
}
