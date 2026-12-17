import path from "node:path";
import type { SoftwareFactoryKernel, StartSessionResult } from "../kernel/kernel.js";
import type { ProjectCheckOptions } from "../onboarding/check.js";
import type { DeliveryTree } from "../onboarding/model.js";
import { approvalRequests, sameBinding, validateApprovalDecision, type ApprovalDecision } from "./approvals.js";
import {
  decomposeRequirement,
  type DecomposeRequirementInput,
  type RequirementDecomposePlan,
} from "./decompose.js";
import { buildRequirements, listRequirementMetadata, saveRequirement, type RequirementInput } from "./requirements.js";
import { workflowStore } from "./workflows.js";

export type SaveWorkflowOptions = Omit<ProjectCheckOptions, "projectId" | "project" | "repo"> & { pipelineId?: string };

export function createDeliveryApi(kernel: SoftwareFactoryKernel) {
  function scope(projectId: string, factoryId?: string) {
    if (typeof projectId !== "string" || !/^[a-z0-9][a-z0-9_-]{1,63}$/.test(projectId)) {
      throw new Error("Invalid project id");
    }
    const factory = kernel.factories.get(factoryId);
    if (!factory.valid || (factoryId !== undefined && factory.id !== factoryId)) throw new Error("Invalid factory");
    const { config, summary } = kernel.projects.get(projectId, factory.id);
    if (summary.id !== projectId) throw new Error("Invalid project binding");
    return { factory, config, summary };
  }

  async function detail(runId: string, projectId: string, factoryId: string) {
    const result = await kernel.sessions.get(runId, factoryId, { skipExtras: true });
    if (result.state.projectId !== projectId || result.summary.factoryId !== factoryId || result.state.runId !== runId) {
      throw new Error("Session not found in project");
    }
    return result;
  }

  function details(projectId: string, factoryId: string) {
    return Promise.all(kernel.sessions.list({ projectId, factoryId })
      .filter(s => s.factoryId === factoryId)
      .map(s => detail(s.sessionId, projectId, factoryId)));
  }

  const requirements = {
    list: async (projectId: string, factoryId?: string) => {
      const { factory } = scope(projectId, factoryId);
      const metadata = listRequirementMetadata(factory.runsDir, factory.id, projectId);
      const specs = kernel.factories.listSpecs(factory.id)
        .filter(spec => spec.valid && spec.projectId === projectId)
        .map(spec => ({ projectId, requirementId: spec.requirementId ?? spec.id, specId: spec.id }));
      const items = buildRequirements(factory.id, await details(projectId, factory.id), metadata, specs);
      const cycles = kernel.checkpoints.list({ projectId, factoryId: factory.id });
      for (const item of items) {
        for (const cycle of cycles) {
          if (item.requirementId === cycle.requirementId) item.interventionCount += cycle.additionalInterventions;
        }
      }
      return items;
    },
    get: async (requirementId: string, projectId: string, factoryId?: string) => {
      const result = (await requirements.list(projectId, factoryId)).find(it => it.requirementId === requirementId);
      if (!result) throw new Error("Requirement not found");
      return result;
    },
    save: (input: RequirementInput, factoryId?: string) => {
      const { factory } = scope(input.projectId, factoryId);
      return saveRequirement(factory.runsDir, factory.id, input);
    },
    decompose: async (
      input: Omit<DecomposeRequirementInput, "kernel">
    ): Promise<RequirementDecomposePlan> => {
      return decomposeRequirement({
        ...input,
        kernel,
      });
    },
  };

  function versions(projectId: string, factoryId?: string) {
    const { factory } = scope(projectId, factoryId);
    return workflowStore(path.dirname(factory.configPath), factory.id, projectId);
  }

  const workflows = {
    list: (projectId: string, factoryId?: string) => versions(projectId, factoryId).list(),
    get: (projectId: string, version: string, factoryId?: string) => versions(projectId, factoryId).get(version),
    activate: (projectId: string, version: string, factoryId?: string) => versions(projectId, factoryId).activate(version),
    compare: (projectId: string, from: string, to: string, factoryId?: string) =>
      versions(projectId, factoryId).compare(from, to),
    save: async (projectId: string, tree: DeliveryTree, options: SaveWorkflowOptions = {}, factoryId?: string) => {
      const { factory, config, summary } = scope(projectId, factoryId);
      const { pipelineId = summary.defaultPipeline, ...checks } = options;
      const pipeline = pipelineId === undefined ? undefined : kernel.pipelines.get(pipelineId, factory.id).config;
      if (pipeline && pipeline.metadata.id !== pipelineId) throw new Error("Invalid pipeline binding");
      const project = { ...config, target: { ...config.target, repo: summary.repo } };
      return workflowStore(path.dirname(factory.configPath), factory.id, projectId)
        .save(tree, { ...checks, projectId, repo: summary.repo, project }, pipeline);
    },
  };

  const nodes = {
    list: async (runId: string, projectId: string, factoryId?: string) => {
      const { factory } = scope(projectId, factoryId);
      return (await detail(runId, projectId, factory.id)).nodeInstances ?? [];
    },
  };

  const approvals = {
    list: async (projectId: string, factoryId?: string) => {
      const { factory } = scope(projectId, factoryId);
      return (await details(projectId, factory.id))
        .flatMap(it => approvalRequests(it));
    },
    decide: async (input: ApprovalDecision): Promise<StartSessionResult> => {
      const decision = structuredClone(input);
      if (!decision.projectId || !decision.factoryId || !decision.runId) throw new Error("Missing approval scope");
      const { factory } = scope(decision.projectId, decision.factoryId);
      const session = await detail(decision.runId, decision.projectId, factory.id);
      const rows = approvalRequests(session);
      const consumed = decision.grantRef && rows.find(row => row.authorization?.grantRef === decision.grantRef);
      if (consumed) {
        if (!sameBinding(consumed, decision) || !["approve", "reject"].includes(decision.decision) ||
            (decision.requestDigest !== undefined && decision.requestDigest !== consumed.authorization?.requestDigest) ||
            consumed.status !== (decision.decision === "approve" ? "approved" : "rejected")) {
          throw new Error("Conflicting authorization replay");
        }
        return { sessionId: decision.runId, factoryId: factory.id, status: session.state.status };
      }
      const request = rows.find(it => it.status === "pending" && it.approvalId === decision.approvalId);
      if (!request) throw new Error("Missing or stale approval request");
      validateApprovalDecision(request, decision);
      if (request.reason === "observation_review") {
        if (!request.approvalId) throw new Error("Missing observation id");
        await kernel.sessions.reviewObservation(decision.runId, request.approvalId,
          decision.decision === "approve" ? "confirm" : "reject", factory.id, decision);
        return { sessionId: decision.runId, factoryId: factory.id, status: session.state.status };
      }
      return kernel.sessions.approve(decision.runId, {
        factoryId: factory.id, approvalId: decision.approvalId, decision: decision.decision,
        expectedReceiptDigest: decision.receiptDigest, approvalExpiresAt: decision.expiresAt,
        grantRef: decision.grantRef, comment: decision.grantRef ? undefined : decision.basis, wait: false, recordAdr: false,
      });
    },
  };

  return { requirements, workflows, nodes, approvals };
}
