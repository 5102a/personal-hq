import fs from "node:fs";
import path from "node:path";
import { validatePipelineConfig } from "../config/loader.js";
import { assertNoSecretLeak } from "../decision/protocols.js";
import { writeJsonAtomic } from "../engine/gate.js";
import { checkProject, type ProjectCheckOptions } from "../onboarding/check.js";
import { validId, type DeliveryTree, type ReplayReport } from "../onboarding/model.js";
import { claim, digest } from "../state/actions.js";
import type { ExecutionNode, PipelineConfig, WorkOrder } from "../types.js";

export interface WorkflowDefinition extends Pick<DeliveryTree, "nodes" | "sources" | "mapper" | "sourceDigest" | "gaps"> {
  kind: "WorkflowDefinition";
  factoryId: string;
  projectId: string;
  version: string;
  createdAt: string;
  active: boolean;
  treeDigest: string;
  replay: ReplayReport;
  replayInputs: Array<{ requirementId: string; digest: string }>;
  pipelineId?: string;
  pipelineDigest?: string;
  repositoryDigest: string;
}

export interface WorkflowDiff {
  from: string;
  to: string;
  added: string[];
  removed: string[];
  changed: string[];
  replayChanged: string[];
  pipelineChanged: boolean;
  sourcesChanged: boolean;
  gapsAdded: string[];
  gapsResolved: string[];
}

type Revision = Omit<WorkflowDefinition, "active">;
interface History {
  revisions: Revision[];
  activeVersion?: string;
}

function diff(before: Revision, after: Revision): WorkflowDiff {
  const left = new Map(before.nodes.map(n => [n.id, n]));
  const right = new Map(after.nodes.map(n => [n.id, n]));
  const cases = (row: Revision) => new Map(row.replay.cases.map((c, i) =>
    [c.requirementId, digest([c, row.replayInputs[i]])]));
  const a = cases(before);
  const b = cases(after);
  return {
    from: before.version, to: after.version,
    added: [...right.keys()].filter(id => !left.has(id)),
    removed: [...left.keys()].filter(id => !right.has(id)),
    changed: [...left.keys()].filter(id => right.has(id) && digest(left.get(id)) !== digest(right.get(id))),
    replayChanged: [...new Set([...a.keys(), ...b.keys()])].filter(id => a.get(id) !== b.get(id)),
    pipelineChanged: before.pipelineDigest !== after.pipelineDigest,
    sourcesChanged: before.sourceDigest !== after.sourceDigest || digest(before.sources) !== digest(after.sources),
    gapsAdded: after.gaps.filter(g => !before.gaps.includes(g)),
    gapsResolved: before.gaps.filter(g => !after.gaps.includes(g)),
  };
}

function verifyActivation(row: Revision) {
  if (row.gaps.length || !row.nodes.length || row.replay.status !== "matched" || !row.replay.cases.length ||
      row.replay.cases.some(c => c.issues.length || c.matched !== row.nodes.length)) {
    throw new Error("Workflow has unresolved gaps or unverified replay");
  }
}

// Pipeline declarations constrain the mapping. They cannot supply missing replay evidence.
function nodeGaps(tree: Pick<DeliveryTree, "nodes">, executionNodes: ExecutionNode[] = [], effective = false) {
  const gaps: string[] = [];
  const positions = new Map(executionNodes.map((n, i) => [n.id, i]));
  for (const node of tree.nodes) {
    if (node.binding === "unresolved") gaps.push("unresolved:" + node.id);

    const position = positions.get(node.id);
    const runtime = position === undefined ? undefined : executionNodes[position];
    const kind = runtime?.kind === "pipeline" && runtime.live ? "live" : runtime?.kind;
    if (effective && !runtime && (node.confirm === "human" ||
        (node.binding === "host-adapter" && node.kind !== "action"))) {
      gaps.push("missing-node:" + node.id);
    }
    if (runtime && (node.kind !== kind || (node.confirm === "human" && runtime.decisionGate) ||
        (runtime.kind === "pipeline" && runtime.environment !== node.environment))) {
      gaps.push("pipeline-conflict:" + node.id);
    }
    if (position !== undefined && node.requires.some(id => (positions.get(id) ?? -1) >= position)) {
      gaps.push("pipeline-order:" + node.id);
    }
  }
  // Work orders may extend the workflow with additional requirements.
  if (effective) return gaps;
  const mapped = new Set(tree.nodes.map(n => n.id));
  for (const id of positions.keys()) if (!mapped.has(id)) gaps.push("pipeline-unmapped:" + id);
  return gaps;
}

export function workflowStore(configDir: string, factoryId: string, projectId: string) {
  if (!validId(factoryId) || !validId(projectId)) throw new Error("Invalid workflow scope");
  const file = path.join(configDir, "workflows-" + digest([factoryId, projectId]) + ".local.json");

  function read(): History {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return { revisions: [] };
    if (!stat.isFile()) throw new Error("Invalid workflow store");
    const history: History = JSON.parse(fs.readFileSync(file, "utf8"));
    const seen = new Set<string>();
    for (const { version, createdAt, ...body } of history.revisions) {
      if (body.kind !== "WorkflowDefinition" || body.factoryId !== factoryId || body.projectId !== projectId ||
          seen.has(version) || digest(body) !== version || !Number.isFinite(Date.parse(createdAt))) {
        throw new Error("Invalid workflow revision");
      }
      seen.add(version);
    }
    if (history.activeVersion !== undefined) verifyActivation(find(history, history.activeVersion));
    return history;
  }

  function find(history: History, version: string) {
    const row = history.revisions.find(r => r.version === version);
    if (!row) throw new Error("Unknown workflow version");
    return row;
  }

  function view(history: History, row: Revision): WorkflowDefinition {
    return { ...row, active: history.activeVersion === row.version };
  }

  function update(change: (history: History) => Revision) {
    const release = claim(file + ".lock");
    try {
      const history = read();
      const row = change(history);
      writeJsonAtomic(file, history);
      return view(history, row);
    } finally {
      release();
    }
  }

  return {
    list() {
      const history = read();
      return history.revisions.map(row => view(history, row));
    },
    get(version: string) {
      const history = read();
      return view(history, find(history, version));
    },
    async save(draft: DeliveryTree, options: ProjectCheckOptions, config?: PipelineConfig) {
      if (options.projectId !== projectId) throw new Error("Workflow project mismatch");
      const pipeline = structuredClone(config);
      if (pipeline !== undefined && !validatePipelineConfig(pipeline).valid) throw new Error("Invalid pipeline");
      const tree = structuredClone(draft);
      // Rebuild from reviewed repository sources. Never run project commands or host probes when saving.
      const repo = path.resolve(configDir, options.repo);
      const project = options.project && {
        ...options.project, target: { ...options.project.target, repo: path.resolve(configDir, options.project.target.repo) },
      };
      const repositoryDigest = digest(fs.realpathSync(repo));
      const replay = structuredClone(options.replay ?? []);
      const { report } = await checkProject(tree, { ...options, repo, project, replay, runChecks: false, probe: undefined });
      const gaps = [...tree.gaps, ...nodeGaps(tree, pipeline?.executionNodes)];
      if (report.replay.status !== "matched") gaps.push("replay:" + report.replay.status);
      const body = {
        kind: "WorkflowDefinition" as const, factoryId, projectId, repositoryDigest, treeDigest: tree.digest,
        mapper: tree.mapper, sourceDigest: tree.sourceDigest, sources: tree.sources, nodes: tree.nodes,
        replay: report.replay, gaps,
        replayInputs: replay.map(trace => ({ requirementId: trace.requirementId, digest: digest(trace) })),
        ...(pipeline ? { pipelineId: pipeline.metadata.id, pipelineDigest: digest(pipeline) } : {}),
      };
      assertNoSecretLeak(body);
      const version = digest(body);
      return update(history => {
        const existing = history.revisions.find(row => row.version === version);
        if (existing) return existing;
        const row = { ...body, version, createdAt: new Date().toISOString() };
        history.revisions.push(row);
        return row;
      });
    },
    activate(version: string) {
      return update(history => {
        const row = find(history, version);
        verifyActivation(row);
        history.activeVersion = version;
        return row;
      });
    },
    compare(from: string, to: string) {
      const history = read();
      return diff(find(history, from), find(history, to));
    },
  };
}

/** Capture once at run creation. Resuming a run must keep the receipt's original reference. */
export function pinWorkflow(
  configDir: string, factoryId: string, projectId: string | undefined, pipeline: PipelineConfig | undefined,
  binding: { spec: Pick<WorkOrder, "executionNodes">; targetRepo: string; registeredRepo?: string },
) {
  // Standalone legacy runs may derive a non-identifier factory name from the directory.
  if (!projectId || !validId(factoryId)) return undefined;
  const active = workflowStore(configDir, factoryId, projectId).list().find(row => row.active);
  if (!active || active.pipelineId !== pipeline?.metadata.id) return undefined;
  if (pipeline && active.pipelineDigest !== digest(pipeline)) throw new Error("Active workflow pipeline changed");
  const { spec, targetRepo, registeredRepo } = binding;
  if (!registeredRepo || digest(fs.realpathSync(path.resolve(configDir, registeredRepo))) !== active.repositoryDigest ||
      digest(fs.realpathSync(targetRepo)) !== active.repositoryDigest) {
    throw new Error("Active workflow repository mismatch");
  }
  if (nodeGaps(active, spec.executionNodes, true).length) throw new Error("Active workflow node policy mismatch");
  return active.version;
}
