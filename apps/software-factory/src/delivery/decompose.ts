import fs from "node:fs";
import path from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { loadFactoryConfig, resolveEffectiveWorkOrder, validateWorkOrder } from "../config/loader.js";
import { replaceAtomicFile, writeJsonAtomic } from "../engine/gate.js";
import type { SoftwareFactoryKernel } from "../kernel/kernel.js";
import { digest } from "../state/actions.js";
import type { ExecutionNode, RiskLevel, WorkOrder } from "../types.js";
import { listRequirementMetadata, type RequirementInput } from "./requirements.js";

const SPEC_ID_PATTERN = /^[a-z0-9][a-z0-9-_]{1,63}$/;

export interface DecomposeTaskInput {
  id?: string;
  title?: string;
  goal: string;
  requirements?: string[];
  nonGoals?: string[];
  allowedPaths?: string[];
  forbiddenPaths?: string[];
  dependsOn?: string[];
  testCommand?: string;
  pipeline?: string;
  riskLevel?: RiskLevel;
}

export interface DecomposeRequirementInput {
  kernel: SoftwareFactoryKernel;
  factoryId?: string;
  projectId: string;
  requirementId: string;
  requirement?: RequirementInput;
  riskLevel?: RiskLevel;
  tasks?: DecomposeTaskInput[];
  autoEnqueue?: boolean;
  overwrite?: boolean;
  onEnqueue?: (record: QueuedWorkOrderRecord) => void | Promise<void>;
}

export interface QueuedWorkOrderRecord {
  apiVersion: "software-factory/v1";
  kind: "QueuedWorkOrder";
  status: "queued" | "dispatched";
  factoryId: string;
  projectId: string;
  requirementId: string;
  specId: string;
  specPath: string;
  riskLevel: RiskLevel;
  dependsOn: string[];
  enqueuedAt: string;
  dispatchedAt?: string;
  runId?: string;
}

export interface CandidateWorkOrderRecord {
  apiVersion: "software-factory/v1";
  kind: "CandidateWorkOrder";
  status: "pending_approval" | "approved" | "rejected";
  factoryId: string;
  projectId: string;
  requirementId: string;
  specId: string;
  riskLevel: RiskLevel;
  dependsOn: string[];
  spec: WorkOrder;
  yaml: string;
  createdAt: string;
  updatedAt: string;
  decidedAt?: string;
  decisionBasis?: string;
}

export interface DecomposedSpecPlan {
  taskId: string;
  specId: string;
  title: string;
  goal: string;
  riskLevel: RiskLevel;
  status: "enqueued" | "created" | "pending_approval";
  specPath?: string;
  candidatePath?: string;
  candidateYamlPath?: string;
  queuePath?: string;
  dependsOn: string[];
  executionNodes: ExecutionNode[];
  spec: WorkOrder;
  yaml: string;
}

export interface RequirementDecomposePlan {
  factoryId: string;
  projectId: string;
  requirementId: string;
  riskLevel: RiskLevel;
  requiresApproval: boolean;
  autoEnqueued: boolean;
  specs: DecomposedSpecPlan[];
  queued: QueuedWorkOrderRecord[];
  candidates: CandidateWorkOrderRecord[];
  createdAt: string;
}

function sanitizeSpecId(raw: string, fallbackPrefix = "wo"): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  let candidate = cleaned;
  if (!candidate || candidate.length < 2) {
    candidate = `${fallbackPrefix}-${digest(raw).slice(0, 8)}`;
  }
  if (!/^[a-z0-9]/.test(candidate)) {
    candidate = `w-${candidate}`.slice(0, 64);
  }
  if (!SPEC_ID_PATTERN.test(candidate)) {
    candidate = `${fallbackPrefix}-${digest(raw).slice(0, 8)}`;
  }
  return candidate;
}

function detectDependencyCycle(edges: Map<string, string[]>): void {
  const state = new Map<string, "visiting" | "visited">();
  function visit(node: string): void {
    const current = state.get(node);
    if (current === "visiting") {
      throw new Error(`Circular dependency detected involving task '${node}'`);
    }
    if (current === "visited") return;
    state.set(node, "visiting");
    for (const dep of edges.get(node) ?? []) {
      if (edges.has(dep)) visit(dep);
    }
    state.set(node, "visited");
  }
  for (const node of edges.keys()) {
    visit(node);
  }
}

export function listCandidateWorkOrders(
  runsDir: string,
  filter?: {
    factoryId?: string;
    projectId?: string;
    requirementId?: string;
    status?: CandidateWorkOrderRecord["status"];
  }
): CandidateWorkOrderRecord[] {
  const dir = path.join(runsDir, ".requirements", "candidates");
  if (!fs.existsSync(dir)) return [];
  const results: CandidateWorkOrderRecord[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as CandidateWorkOrderRecord;
      if (parsed.kind !== "CandidateWorkOrder") continue;
      if (filter?.factoryId && parsed.factoryId !== filter.factoryId) continue;
      if (filter?.projectId && parsed.projectId !== filter.projectId) continue;
      if (filter?.requirementId && parsed.requirementId !== filter.requirementId) continue;
      if (filter?.status && parsed.status !== filter.status) continue;
      results.push(parsed);
    } catch {
      // Ignore corrupt candidate files
    }
  }
  return results;
}

export function listQueuedWorkOrders(
  runsDir: string,
  filter?: {
    factoryId?: string;
    projectId?: string;
    requirementId?: string;
    status?: QueuedWorkOrderRecord["status"];
  }
): QueuedWorkOrderRecord[] {
  const dir = path.join(runsDir, ".requirements", "queue");
  if (!fs.existsSync(dir)) return [];
  const results: QueuedWorkOrderRecord[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as QueuedWorkOrderRecord;
      if (parsed.kind !== "QueuedWorkOrder") continue;
      if (filter?.factoryId && parsed.factoryId !== filter.factoryId) continue;
      if (filter?.projectId && parsed.projectId !== filter.projectId) continue;
      if (filter?.requirementId && parsed.requirementId !== filter.requirementId) continue;
      if (filter?.status && parsed.status !== filter.status) continue;
      results.push(parsed);
    } catch {
      // Ignore corrupt queue files
    }
  }
  return results;
}

export function markQueuedWorkOrderDispatched(
  runsDir: string,
  match: { specId?: string; specPath?: string; requirementId?: string },
  runId: string
): boolean {
  const dir = path.join(runsDir, ".requirements", "queue");
  if (!fs.existsSync(dir)) return false;
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith(".json")) continue;
    const filePath = path.join(dir, name);
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as QueuedWorkOrderRecord;
      if (parsed.kind !== "QueuedWorkOrder" || parsed.status !== "queued") continue;
      const specMatches =
        (match.specPath && path.resolve(parsed.specPath) === path.resolve(match.specPath)) ||
        (match.specId && parsed.specId === match.specId);
      if (!specMatches) continue;
      if (match.requirementId && parsed.requirementId !== match.requirementId) continue;
      writeJsonAtomic(filePath, {
        ...parsed,
        status: "dispatched",
        dispatchedAt: new Date().toISOString(),
        runId,
      } satisfies QueuedWorkOrderRecord);
      return true;
    } catch {
      // Ignore corrupt queue files
    }
  }
  return false;
}

export async function decomposeRequirement(input: DecomposeRequirementInput): Promise<RequirementDecomposePlan> {
  const factory = input.kernel.factories.get(input.factoryId);
  const { config: project } = input.kernel.projects.get(input.projectId, factory.id);
  const requirementId = input.requirementId.trim();
  if (!requirementId) {
    throw new Error("Expected non-empty requirementId");
  }

  let tasks = input.tasks;
  if (!tasks || tasks.length === 0) {
    const saved =
      input.requirement ??
      listRequirementMetadata(factory.runsDir, factory.id, input.projectId).find(
        (item) => item.requirementId === requirementId
      );
    if (!saved || !saved.acceptance.length) {
      throw new Error(
        `Requirement '${requirementId}' has no tasks or saved acceptance criteria in project '${input.projectId}'.`
      );
    }
    tasks = saved.acceptance.map((criterion, idx) => ({
      id: sanitizeSpecId(`${requirementId}-task-${idx + 1}`),
      title: `${saved.title} (${idx + 1}/${saved.acceptance.length})`,
      goal: criterion,
      requirements: [criterion],
    }));
  }

  const resolvedTasks = tasks.map((task, idx) => {
    const rawId = task.id?.trim() || `${requirementId}-task-${idx + 1}`;
    const specId = sanitizeSpecId(rawId);
    if (!task.goal || !task.goal.trim()) {
      throw new Error(`Task '${rawId}' must define a non-empty goal`);
    }
    return { rawId, specId, task };
  });

  const seenSpecIds = new Set<string>();
  const idMap = new Map<string, string>();
  for (const item of resolvedTasks) {
    if (seenSpecIds.has(item.specId)) {
      throw new Error(`Duplicate decomposed spec id '${item.specId}'`);
    }
    seenSpecIds.add(item.specId);
    idMap.set(item.rawId, item.specId);
    idMap.set(item.specId, item.specId);
  }

  const dependencyGraph = new Map<string, string[]>();
  const resolvedDepsBySpec = new Map<string, string[]>();
  for (const item of resolvedTasks) {
    const deps: string[] = [];
    for (const rawDep of item.task.dependsOn ?? []) {
      const depSpecId = idMap.get(rawDep.trim()) ?? sanitizeSpecId(rawDep);
      if (depSpecId === item.specId) {
        throw new Error(`Task '${item.specId}' cannot depend on itself`);
      }
      if (!deps.includes(depSpecId)) {
        deps.push(depSpecId);
      }
    }
    dependencyGraph.set(item.specId, deps);
    resolvedDepsBySpec.set(item.specId, deps);
  }
  detectDependencyCycle(dependencyGraph);

  const factoryConfig = loadFactoryConfig(factory.configPath, { homeDir: input.kernel.homeDir });
  const grouped = factoryConfig.runtime.approvalMode === "three-gates";
  const defaultRiskLevel: RiskLevel = input.riskLevel ?? project.defaults?.riskLevel ?? "yellow";
  const defaultAllowedPaths =
    project.defaults?.scope?.allowedPaths && project.defaults.scope.allowedPaths.length > 0
      ? project.defaults.scope.allowedPaths
      : ["src/**", "tests/**"];
  const defaultForbiddenPaths =
    project.defaults?.scope?.forbiddenPaths && project.defaults.scope.forbiddenPaths.length > 0
      ? project.defaults.scope.forbiddenPaths
      : [".env*", "holdout/**"];

  const repoForSpecsDir = path.isAbsolute(project.target.repo)
    ? project.target.repo
    : path.relative(factory.specsDir, path.resolve(factory.rootDir, project.target.repo)) || ".";

  const nowIso = new Date().toISOString();
  const specs: DecomposedSpecPlan[] = [];
  const queued: QueuedWorkOrderRecord[] = [];
  const candidates: CandidateWorkOrderRecord[] = [];

  for (const item of resolvedTasks) {
    const { rawId, specId, task } = item;
    const taskRisk: RiskLevel = task.riskLevel ?? defaultRiskLevel;
    const deps = resolvedDepsBySpec.get(specId) ?? [];
    const executionNodes: ExecutionNode[] = deps.map((depSpecId) => {
      const rawNodeId = `dep-${depSpecId}`;
      const nodeId = rawNodeId.length <= 64 ? rawNodeId : `dep-${digest(depSpecId).slice(0, 16)}`;
      return {
        id: nodeId,
        kind: "work_order",
        specId: depSpecId,
      };
    });

    const allowedPaths =
      task.allowedPaths && task.allowedPaths.length > 0 ? task.allowedPaths : defaultAllowedPaths;
    const forbiddenPaths =
      task.forbiddenPaths && task.forbiddenPaths.length > 0 ? task.forbiddenPaths : defaultForbiddenPaths;
    const title = task.title?.trim() || `${requirementId}: ${task.goal.trim().slice(0, 80)}`;
    const requirements =
      task.requirements && task.requirements.length > 0 ? task.requirements : [task.goal.trim()];
    const nonGoals =
      task.nonGoals && task.nonGoals.length > 0 ? task.nonGoals : ["Do not modify unrelated files."];

    const rawDoc: Record<string, unknown> = {
      apiVersion: "software-factory/v1",
      kind: "WorkOrder",
      ...(executionNodes.length > 0 ? { executionNodes } : {}),
      metadata: {
        id: specId,
        title,
        requirementId,
        riskLevel: taskRisk,
      },
      project: input.projectId,
      ...(task.pipeline ? { pipeline: task.pipeline } : {}),
      target: {
        repo: repoForSpecsDir,
        ...(project.target.baseBranch ? { baseBranch: project.target.baseBranch } : {}),
        ...(project.target.branchPrefix ? { branchPrefix: project.target.branchPrefix } : {}),
      },
      intent: {
        goal: task.goal.trim(),
        requirements,
        nonGoals,
      },
      scope: {
        allowedPaths,
        forbiddenPaths,
      },
      gates: {
        ...(task.testCommand
          ? {
              deterministic: [{ name: "tests", command: task.testCommand, timeoutSec: 120 }],
            }
          : project.defaults?.gates?.deterministic?.length
            ? { deterministic: project.defaults.gates.deterministic }
            : {}),
        review: project.defaults?.gates?.review ?? { enabled: true, requireApprove: true },
      },
    };

    const validation = validateWorkOrder(rawDoc, factoryConfig, {
      projectsDir: factory.projectsDir,
      pipelinesDir: factory.pipelinesDir,
      project,
    });
    if (!validation.valid || !validation.spec) {
      const detail = validation.issues.map((i) => `${i.path}: ${i.message}`).join("; ");
      throw new Error(`Invalid decomposed WorkOrder '${specId}': ${detail}`);
    }

    const yamlText = stringifyYaml(rawDoc);

    if (taskRisk === "green" || (grouped && taskRisk === "yellow")) {
      const specPath = path.join(factory.specsDir, `${specId}.yaml`);
      if (fs.existsSync(specPath) && !input.overwrite) {
        throw new Error(`Spec already exists: ${specPath}`);
      }
      fs.mkdirSync(factory.specsDir, { recursive: true });
      const tmpSpec = `${specPath}.tmp.${process.pid}`;
      fs.writeFileSync(tmpSpec, yamlText, "utf8");
      let resolvedSpec = validation.spec;
      try {
        resolvedSpec = resolveEffectiveWorkOrder(tmpSpec, factoryConfig, {
          projectsDir: factory.projectsDir,
          pipelinesDir: factory.pipelinesDir,
        }).spec;
        replaceAtomicFile(tmpSpec, specPath);
      } catch (err) {
        if (fs.existsSync(tmpSpec)) fs.unlinkSync(tmpSpec);
        throw err;
      }

      let queuePath: string | undefined;
      if (!grouped && input.autoEnqueue !== false) {
        const queueDir = path.join(factory.runsDir, ".requirements", "queue");
        queuePath = path.join(queueDir, `${digest([factory.id, input.projectId, requirementId, specId])}.json`);
        const queueRecord: QueuedWorkOrderRecord = {
          apiVersion: "software-factory/v1",
          kind: "QueuedWorkOrder",
          status: "queued",
          factoryId: factory.id,
          projectId: input.projectId,
          requirementId,
          specId,
          specPath,
          riskLevel: "green",
          dependsOn: deps,
          enqueuedAt: nowIso,
        };
        writeJsonAtomic(queuePath, queueRecord);
        queued.push(queueRecord);
        if (input.onEnqueue) {
          await input.onEnqueue(queueRecord);
        }
      }

      specs.push({
        taskId: rawId,
        specId,
        title,
        goal: task.goal.trim(),
        riskLevel: taskRisk,
        status: queuePath ? "enqueued" : "created",
        specPath,
        ...(queuePath ? { queuePath } : {}),
        dependsOn: deps,
        executionNodes,
        spec: resolvedSpec,
        yaml: yamlText,
      });
    } else {
      const candidatesDir = path.join(factory.runsDir, ".requirements", "candidates");
      const baseKey = digest([factory.id, input.projectId, requirementId, specId]).slice(0, 16);
      const candidatePath = path.join(candidatesDir, `${specId}-${baseKey}.json`);
      const candidateYamlPath = path.join(candidatesDir, `${specId}-${baseKey}.yaml`);
      const candidateRecord: CandidateWorkOrderRecord = {
        apiVersion: "software-factory/v1",
        kind: "CandidateWorkOrder",
        status: "pending_approval",
        factoryId: factory.id,
        projectId: input.projectId,
        requirementId,
        specId,
        riskLevel: taskRisk,
        dependsOn: deps,
        spec: validation.spec,
        yaml: yamlText,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      writeJsonAtomic(candidatePath, candidateRecord);
      const tmpYamlPath = `${candidateYamlPath}.tmp.${process.pid}`;
      fs.writeFileSync(tmpYamlPath, yamlText, "utf8");
      replaceAtomicFile(tmpYamlPath, candidateYamlPath);
      candidates.push(candidateRecord);

      specs.push({
        taskId: rawId,
        specId,
        title,
        goal: task.goal.trim(),
        riskLevel: taskRisk,
        status: "pending_approval",
        candidatePath,
        candidateYamlPath,
        dependsOn: deps,
        executionNodes,
        spec: validation.spec,
        yaml: yamlText,
      });
    }
  }

  return {
    factoryId: factory.id,
    projectId: input.projectId,
    requirementId,
    riskLevel: defaultRiskLevel,
    requiresApproval: grouped || candidates.length > 0,
    autoEnqueued: queued.length > 0,
    specs,
    queued,
    candidates,
    createdAt: nowIso,
  };
}
