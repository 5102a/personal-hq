import { digest } from "../state/actions.js";
import { validateTraces, type DeliveryTrace, type DeliveryTree, type MappedNode, type ReplayIssue, type ReplayReport } from "./model.js";

export function replayDelivery(tree: DeliveryTree, traces: DeliveryTrace[]): ReplayReport {
  const { digest: expected, ...body } = tree;
  if (body.kind !== "DeliveryTreeDraft" || digest(body) !== expected) throw new Error("Invalid or changed tree digest");
  for (const id of validateTraces(traces)) {
    if (tree.referenceIds.includes(id)) throw new Error("Discovery/replay overlap");
  }
  const cases = traces.map(trace => compareTrace(tree.nodes, trace));
  const status = cases.some(c => c.issues.length) ? "mismatch"
    : !cases.length || tree.gaps.length || !tree.nodes.length ? "unverified" : "matched";
  return { status, cases };
}

export function compareTrace(nodes: MappedNode[], { requirementId, version, events }: DeliveryTrace) {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const issues: ReplayIssue[] = [];
  const seen = new Set<string>();
  let artifact = version;
  for (const e of events) {
    const step = e.step;
    const node = byId.get(step);
    if (!node) { issues.push({ step, code: "unexpected" }); continue; }
    if (seen.has(step)) issues.push({ step, code: "duplicate" });
    for (const parent of node.requires) {
      if (!seen.has(parent)) issues.push({ step, code: "order", expected: parent });
    }
    seen.add(step);
    if (e.requires && (e.requires.length !== node.requires.length || e.requires.some(id => !node.requires.includes(id)))) {
      issues.push({ step, code: "dependencies", expected: node.requires.join(",") });
    }
    if (e.kind && node.kind !== e.kind) issues.push({ step, code: "kind", expected: node.kind });
    if (!e.evidenceRef) issues.push({ step, code: "evidence" });
    if (e.status === "rolled_back") issues.push({ step, code: "rolled_back" });
    else if (e.status !== node.observe && !(node.observe === "passed" && e.status === "succeeded")) {
      issues.push({ step, code: "unconfirmed", expected: node.observe });
    }
    if (node.environment !== e.environment) issues.push({ step, code: "environment", expected: node.environment });
    artifact ??= e.version;
    if ((e.version && e.version !== artifact) ||
        (!e.version && (node.versioned || (version && node.id === "build")))) {
      issues.push({ step, code: "version", expected: artifact });
    }
  }
  for (const node of nodes) {
    if (!seen.has(node.id)) issues.push({ step: node.id, code: "missing" });
  }
  const affected = new Set(issues.map(i => i.step));
  const matched = nodes.filter(n => !affected.has(n.id)).length;
  return { requirementId, matched, issues };
}
