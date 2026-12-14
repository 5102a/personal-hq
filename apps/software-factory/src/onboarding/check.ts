import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { validateProjectConfig } from "../config/loader.js";
import { currentVersion } from "../engine/inputs.js";
import type { DeterministicCheck, ProjectConfig } from "../types.js";
import { onboardProject } from "./map.js";
import { validId, type DeliveryTree, type MappedNode, type OnboardOptions, type ReplayReport } from "./model.js";
import { replayDelivery } from "./replay.js";
import { openTrial, toolchain, type TrialResult } from "./trial.js";

export interface ProbeRequest {
  projectId: string;
  treeDigest: string;
  id: string;
  kind: MappedNode["kind"];
  environment?: string;
}

export interface ProbeResponse extends ProbeRequest {
  status: "available" | "missing_environment" | "missing_adapter" | "manual";
  evidenceRef: string;
}

export interface ProjectCheckOptions extends Pick<OnboardOptions, "repo" | "sop" | "history" | "replay"> {
  projectId: string;
  /** Host-owned policy, kept out of reports and mapper inputs. */
  project?: ProjectConfig;
  runChecks?: boolean;
  /** Read-only inventory. A successful probe is never an approval or an execution receipt. */
  probe?: (request: ProbeRequest) => Promise<ProbeResponse | undefined>;
}

export interface NodeReadiness extends MappedNode {
  capability: "automatic" | "missing_environment" | "missing_adapter" | "manual" | "host_ready" | "project_verifier" | "unknown";
  compiled: boolean;
  execution: "not_run" | "blocked" | "passed" | "failed";
  blockedBy: string[];
  next: string;
  missing?: string[];
  evidenceRef?: string;
  results?: TrialResult[];
}

export interface ProjectCheckReport {
  projectId: string;
  treeDigest: string;
  replay: ReplayReport;
  gaps: string[];
  localStatus: "unverified" | "unavailable" | "ready" | "blocked" | "passed" | "failed";
  nodes: NodeReadiness[];
}

// Rebuild all commands and bindings from current sources. A checksum alone does not confer trust.
async function rebind(tree: DeliveryTree, options: ProjectCheckOptions, repo: string) {
  const { sop, history, replay, project } = options;
  const fresh = await onboardProject({
    repo, sop, history, replay, requiredGates: project?.requiredGates,
    agent: tree.mapper === "agent" ? async () => ({
      nodes: tree.nodes.map(({ id, kind, requires, sources, environment }) => ({ id, kind, requires, sources, environment })),
    }) : undefined,
  });
  if (fresh.tree.digest !== tree.digest) throw new Error("Mapping or sources changed. Repeat project onboarding.");
  return fresh;
}

function compile(tree: DeliveryTree, base: ProjectConfig) {
  const available = new Map(tree.checks.map(c => [c.name, c]));
  if (available.size !== tree.checks.length) throw new Error("Ambiguous repository check name. Disambiguate before compiling.");
  const gates = new Map<string, DeterministicCheck[]>();
  const deterministic = [...(base.requiredGates?.deterministic ?? [])];
  for (const node of tree.nodes) {
    if (node.binding !== "local-check" || node.environment || !node.checks.length ||
        !node.requires.every(id => gates.has(id))) continue;
    const requires = node.requires.flatMap(id => gates.get(id)!.map(c => c.name));
    const checks = node.checks.map(name => {
      const check = available.get(name);
      if (!check) throw new Error("Missing repository check");
      const gate = { ...check, ...(requires.length ? { requires } : {}) };
      const prior = deterministic.find(c => c.name === name);
      const fallback = base.defaults?.gates?.deterministic?.find(c => c.name === name);
      if ((prior && !isDeepStrictEqual(prior, gate)) || (fallback && !isDeepStrictEqual(fallback, gate))) {
        throw new Error("Mapped check conflicts with project policy");
      }
      if (!prior) deterministic.push(gate);
      return gate;
    });
    gates.set(node.id, checks);
  }
  const project = { ...base, requiredGates: { ...base.requiredGates, deterministic } };
  if (!validateProjectConfig(project).valid) throw new Error("Invalid generated ProjectConfig");
  return { project: gates.size ? project : undefined, gates };
}

async function inspectHost(request: ProbeRequest, probe: ProjectCheckOptions["probe"]):
    Promise<Pick<NodeReadiness, "capability" | "next" | "evidenceRef">> {
  const missing = { capability: "missing_adapter", next: "Bind a read-only host adapter for this node and environment" } as const;
  if (!probe) return missing;
  const unknown = { capability: "unknown", next: "Repeat the host probe with matching project, tree, node and environment" } as const;
  try {
    const response = await probe({ ...request });
    if (response === undefined) return missing;
    if (response?.id !== request.id || response.kind !== request.kind || response.treeDigest !== request.treeDigest ||
        response.projectId !== request.projectId || response.environment !== request.environment ||
        !validId(response.evidenceRef)) return unknown;
    const { evidenceRef } = response;
    switch (response.status) {
      case "available": return { capability: "host_ready", evidenceRef, next: "Obtain current authorization and execution evidence from the host" };
      case "missing_environment": return { capability: response.status, evidenceRef, next: "Provision the target environment and probe again" };
      case "manual": return { capability: response.status, evidenceRef, next: "Request human confirmation for the current operation" };
      case "missing_adapter": return { ...missing, evidenceRef };
      default: return unknown;
    }
  } catch {
    return unknown;
  }
}

function policyChecks(node: MappedNode, tree: DeliveryTree, project: ProjectConfig) {
  return tree.sources.flatMap(s => {
    if (s.type !== "project" || !node.sources.includes(s.ref)) return [];
    const [layer, index] = s.location.split("#");
    const checks = layer === "requiredGates.holdout" ? project.requiredGates?.holdout : project.requiredGates?.deterministic;
    return checks?.[Number(index) - 1] ?? [];
  });
}

/** Generate a detached project candidate and check its local portion without registering a factory. */
export async function checkProject(draft: DeliveryTree, options: ProjectCheckOptions):
    Promise<{ project?: ProjectConfig; report: ProjectCheckReport }> {
  const { projectId, runChecks = false, probe } = options;
  if (typeof runChecks !== "boolean") throw new Error("runChecks must be a boolean");
  const repo = fs.realpathSync(options.repo);
  if (!options.project && fs.existsSync(path.join(repo, ".software-factory", "project.yaml"))) {
    throw new Error("Include the reviewed native project policy in onboarding and checking");
  }
  const base: ProjectConfig = options.project ? structuredClone(options.project) : {
    apiVersion: "software-factory/v1", kind: "ProjectConfig",
    metadata: { id: projectId, name: projectId, integrationMode: "attached" }, target: { repo },
  };
  if (!validateProjectConfig(base).valid || base.metadata.id !== projectId || fs.realpathSync(base.target.repo) !== repo) {
    throw new Error("Invalid or mismatched project and repository");
  }
  base.target.repo = repo;
  replayDelivery(draft, []);
  const input = { ...options, project: base };
  const { tree, replay } = await rebind(draft, input, repo);
  const matched = replay.status === "matched";
  const { project, gates } = matched ? compile(tree, base) : { project: undefined, gates: new Map<string, DeterministicCheck[]>() };
  const tools = toolchain(repo);
  const nodes: NodeReadiness[] = [];
  const ready = new Set<string>();
  const trial = runChecks && project ? openTrial(repo, tools) : undefined;
  try {
    if (trial) await rebind(tree, input, trial.copy);
    for (const node of tree.nodes) {
      const checks = gates.get(node.id);
      const blockedBy = node.requires.filter(id => !ready.has(id));
      const item: NodeReadiness = {
        ...node, compiled: !!checks, blockedBy, capability: "unknown",
        execution: blockedBy.length || !matched ? "blocked" : "not_run", next: "Resolve mapping gaps and repeat independent replay",
      };
      nodes.push(item);
      if (node.confirm === "human") {
        item.capability = "manual";
        item.next = "Request human confirmation for the current operation";
      } else if (node.binding === "project-policy") {
        const policy = policyChecks(node, tree, base);
        const missing = policy.some(c => c.inputs?.some(id => !currentVersion(base.externalInputs?.[id])));
        const needsTool = policy.some(c => "type" in c && c.type === "aap-recipe") && !tools.find("aap");
        item.capability = missing || needsTool ? "missing_environment" : "project_verifier";
        item.next = missing ? "Supply current project inputs" : needsTool ? "Install the required verifier"
          : "Run the existing project verifier in its authorized environment";
      } else if (node.binding === "local-check" && !node.environment) {
        const needed = new Set<string>();
        for (const name of node.checks) {
          const command = tree.checks.find(c => c.name === name)!.command;
          const bin = command.split(" ")[0]!;
          needed.add(bin);
          if (bin !== "make") needed.add("node");
        }
        const missing = [...needed].filter(tool => !tools.find(tool));
        if (missing.length) {
          item.capability = "missing_environment";
          item.missing = missing;
          item.next = "Install missing host tools and probe again";
          continue;
        }
        item.capability = "automatic";
        if (!matched) continue;
        if (!checks || blockedBy.length) {
          item.next = "Satisfy prerequisites before running this check";
          continue;
        }
        item.next = "Run trusted checks in a scratch copy";
        if (trial) {
          item.results = [];
          for (const check of checks) {
            item.results.push(await trial.run(check, base.defaults?.limits?.stepTimeoutSec ?? 120));
          }
          const failures = item.results.filter(r => r.timedOut || r.exitCode !== 0);
          if (failures.length) {
            item.execution = "failed";
            const broken = failures.find(r => !r.missing);
            if (broken) {
              item.next = broken.timedOut ? "Investigate check timeout" : "Fix the failing local check";
            } else {
              item.capability = "missing_environment";
              item.missing = [...new Set(failures.flatMap(r => r.missing ?? []))];
              item.next = "Supply the missing executable or offline dependencies";
            }
            continue;
          }
          item.execution = "passed";
          item.next = "Local check passed";
        }
        ready.add(node.id);
      } else if (matched) {
        const { id, kind, environment } = node;
        Object.assign(item, await inspectHost({ projectId, treeDigest: tree.digest, id, kind, environment }, probe));
      }
    }
  } finally {
    trial?.close();
  }
  const localStatus: ProjectCheckReport["localStatus"] = !matched ? "unverified" : !project ? "unavailable"
    : nodes.some(n => n.execution === "failed" && n.capability !== "missing_environment") ? "failed"
    : ready.size !== gates.size ? "blocked" : trial ? "passed" : "ready";
  return {
    project,
    report: { projectId, treeDigest: tree.digest, replay, gaps: tree.gaps, localStatus, nodes },
  };
}
