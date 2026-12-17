import fs from "node:fs";
import path from "node:path";
import { listQueuedWorkOrders } from "../delivery/decompose.js";
import type { SoftwareFactoryKernel } from "../kernel/kernel.js";
import { readFactoryQueueFile } from "../runtime/queue.js";
import { claim } from "../state/actions.js";
import { diffDefinitions, loadCatalog } from "./catalog.js";
import { type FlowContext, contextFor, factoryFor, previewPlan, probeLeaf, registeredProject } from "./context.js";
import { flowDigest } from "./definition.js";
import { observe, type CompositionHost } from "./host.js";
import { activeOwner, bindOwner, withSpecAdmission } from "./ownership.js";
import { recommendFlows, type FlowRecommendationRequest, type FlowRecommendation } from "./recommend.js";
import { executeSession } from "./session.js";
import { FlowRuntime } from "./runtime.js";
import { runId } from "./store.js";
import {
  FlowError, type FlowMutation, type FlowNode, type FlowPlan, type FlowRequest, type FlowRun, type FlowRunScope, type FlowScope,
} from "./types.js";
import { verifyLeaf } from "./workspace.js";

export const advanceFlow = Symbol("advanceFlow");

export interface StartFlow extends FlowRequest {
  requestId: string;
  planDigest: string;
  previousRunId?: string;
}

function checkPins(runsDir: string, plan: FlowPlan, persist = false) {
  const dir = path.join(runsDir, ".compositions", "pins");
  if (persist) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const release = persist ? claim(path.join(dir, "writer.lock")) : undefined;
  try {
    const missing: [string, string][] = [];
    for (const [ref, hash] of Object.entries(plan.resolvedDefinitions)) {
      // The v1 gate projection follows project policy and is not a user-authored definition.
      if (ref === "project/verify-only@1") continue;
      const project = ref.startsWith("project/") ? plan.request.projectId : undefined;
      const file = path.join(dir, flowDigest([plan.request.factoryId, project, ref]));
      if (!fs.existsSync(file)) missing.push([file, hash]);
      else if (fs.readFileSync(file, "utf8") !== hash) {
        throw new FlowError("REVISION_CONFLICT", "Published content changed. Use a new definition revision.");
      }
    }
    if (persist) {
      for (const [file, hash] of missing) fs.writeFileSync(file, hash, { flag: "wx", mode: 0o600 });
    }
  } finally {
    release?.();
  }
}

export function createCompositionApi(kernel: SoftwareFactoryKernel, host: CompositionHost = {}) {
  function list(scope: FlowScope) {
    const { factory, project } = registeredProject(kernel, scope);
    return loadCatalog(factory.rootDir, scope.projectId, project);
  }

  function get({ factoryId, projectId, ref }: FlowScope & { ref: string }) {
    const item = list({ factoryId, projectId }).find(i => i.ref === ref);
    if (!item) throw new FlowError("DEFINITION_NOT_FOUND", "Unknown composition revision.");
    return item;
  }

  function runtime(scope: FlowScope) {
    const { runsDir } = factoryFor(kernel, scope);
    // The store supplies a fresh run snapshot for each transaction.
    const contexts = new WeakMap<FlowRun, FlowContext>();
    return new FlowRuntime({
      runsDir, homeDir: kernel.homeDir,
      probe(run, node) {
        try {
          const attempt = run.nodes.find(n => n.nodePath === node.nodePath)?.attempts.at(-1);
          if (node.op === "check" && attempt?.status === "reconciling") {
            const { factoryId, projectId, rootRunId } = run;
            const previousExited = host.confirmedExit?.({
              factoryId, projectId, rootRunId, nodePath: node.nodePath, leaseEpoch: attempt.leaseEpoch,
            }) === true;
            return { inputDigest: attempt.inputDigest, previousExited };
          }
          let ctx = contexts.get(run);
          if (!ctx) {
            ctx = contextFor(kernel, run.plan.request, host);
            contexts.set(run, ctx);
          }
          return probeLeaf(ctx, run, node, host);
        } catch {
          return { inputDigest: "unavailable", gap: { status: "waiting_input", issue: {
            code: "POLICY_UNAVAILABLE", owner: "maintainer", nextAction: "Check current host bindings and policy.",
          } } };
        }
      },
      async execute(run, node, signal) {
        const ctx = contextFor(kernel, run.plan.request, host);
        if (node.op === "session.v1") return executeSession(kernel, ctx, run, node, signal, host.session);
        const probe = probeLeaf(ctx, run, node, host);
        if (probe.gap) return probe.gap;
        if (node.op === "join") return { status: "succeeded" };
        if (node.op === "observe") return observe(run, node, ctx.observers[node.capability!]!, signal, ctx.stepTimeoutSec);
        return verifyLeaf(ctx, run, node, signal);
      },
    });
  }

  function publish(run: FlowRun, before?: number) {
    if (before !== run.revision) {
      kernel.eventBus.emit({
        factoryId: run.factoryId, type: "flow.updated",
        payload: { projectId: run.projectId, rootRunId: run.rootRunId, revision: run.revision, status: run.status },
      });
    }
    return run;
  }

  function update(scope: FlowRunScope, change: (engine: FlowRuntime) => FlowRun) {
    const engine = runtime(scope);
    const before = engine.getRun(scope);
    return publish(change(engine), before.revision);
  }

  function start(input: StartFlow) {
    const { planDigest, requestId, previousRunId, ...request } = input;
    const engine = runtime(request);
    const rootRunId = runId(request, requestId);
    try {
      const existing = engine.getRun({ ...request, rootRunId });
      if (flowDigest(existing.plan.request) !== flowDigest(request) || existing.plan.planDigest !== planDigest ||
          existing.previousRunId !== previousRunId) {
        throw new FlowError("REQUEST_CONFLICT", "This request ID is already bound to a different flow.");
      }
      return existing;
    } catch (error) {
      if (!(error instanceof FlowError && error.code === "RUN_NOT_FOUND")) throw error;
    }
    const ctx = contextFor(kernel, request, host);
    const plan = previewPlan(ctx, request);
    if (plan.planDigest !== planDigest) throw new FlowError("PLAN_CHANGED", "Preview this flow again before starting.");
    if (ctx.checkpoints && !ctx.cycleId) throw new FlowError("CHECKPOINT_HOST_MISSING", "Bind the local checkpoint reader.");
    if (ctx.riskLevel === "red" || !ctx.factory.enabled) throw new FlowError("RED_GATE", "Execution is blocked.");
    if (previousRunId) {
      const previous = engine.getRun({ ...request, rootRunId: previousRunId });
      if (previous.plan.request.requirementId !== request.requirementId) {
        throw new FlowError("BINDING_MISMATCH", "The predecessor must belong to the same requirement.");
      }
    }
    const { runsDir } = ctx.factory;
    const create = () => {
      checkPins(runsDir, plan, true);
      return engine.start({ plan, requestId, previousRunId, maxActiveMs: ctx.maxActiveMs, deadlineAt: ctx.deadlineAt });
    };
    if (request.goal !== "develop") return publish(create());
    const specId = request.specId!;
    const created = withSpecAdmission(runsDir, specId, () => {
      const { factoryId } = request;
      const owner = activeOwner(runsDir, factoryId, specId);
      const other = kernel.sessions.list({ factoryId }).some(s => s.specId === specId &&
        (s.live || ["running", "waiting_inputs", "paused_for_approval", "queued"].includes(s.status)));
      const matches = (item: { specId?: string; specPath?: string }) => {
        if (item.specId === specId) return true;
        if (!item.specPath) return false;
        try {
          const resolved = kernel.factories.validateSpec(factoryId, item.specPath);
          return resolved.specId === specId || fs.realpathSync(resolved.specPath) === fs.realpathSync(ctx.specPath!);
        } catch {
          // Invalid queue entries cannot start a session.
          return false;
        }
      };
      const queued = listQueuedWorkOrders(runsDir, { factoryId, status: "queued" }).some(matches);
      const direct = readFactoryQueueFile(ctx.factory.rootDir)?.items.some(item =>
        (item.factoryId ?? factoryId) === factoryId && (!item.status || item.status === "ready" || item.status === "queued") &&
        Boolean(item.specPath) && matches(item));
      const parallel = kernel.parallel.list(factoryId).some(p => ["planned", "running"].includes(p.status) &&
        Object.values(p.tasks).some(matches));
      if ((owner && owner.rootRunId !== rootRunId) || other || queued || direct || parallel) {
        throw new FlowError("SPEC_CONFLICT", "Finish or cancel the existing owner of this work order.");
      }
      const run = create();
      bindOwner(runsDir, specId, run);
      return run;
    });
    return publish(created);
  }

  return {
    list, get, start,
    recommend: (query: FlowRecommendationRequest): FlowRecommendation[] => recommendFlows(kernel, query),
    diff: ({ from, to, ...scope }: FlowScope & { from: string; to: string }) =>
      diffDefinitions(get({ ...scope, ref: from }), get({ ...scope, ref: to })),
    preview(request: FlowRequest) {
      const ctx = contextFor(kernel, request, host);
      const plan = previewPlan(ctx, request);
      checkPins(ctx.factory.runsDir, plan);
      return plan;
    },
    listRuns: (scope: FlowScope) => runtime(scope).listRuns(scope),
    getRun: (scope: FlowRunScope) => runtime(scope).getRun(scope),
    explain: (input: FlowRunScope & { nodePath?: string }) => runtime(input).explain(input),
    previewRetry: (input: FlowRunScope & { nodePath: string }) => runtime(input).previewRetry(input),
    retry: (input: FlowMutation & { nodePath: string; retryDigest: string }) => update(input, engine => engine.retry(input)),
    resume: (input: FlowMutation) => update(input, engine => engine.resume(input)),
    cancel: (input: FlowMutation) => update(input, engine => engine.cancel(input)),
    signal: (input: FlowRunScope & { nodePath: string; revision: number; eventId: string }) =>
      update(input, engine => engine.signal(input)),
    async [advanceFlow](scope: FlowRunScope, onClaim: (node: FlowNode) => void) {
      const engine = runtime(scope);
      const before = engine.getRun(scope);
      const { cycleId, request, nodes } = before.plan;
      const governed = cycleId && !before.cancelRequested && nodes.some(n =>
        n.op === "session.v1" || n.milestone === "merge" || n.milestone === "rollout" || n.milestone === "production");
      // Only an explicitly started run may refresh the human request. A wake-up carries no decision.
      if (governed && before.nodes.some(n => n.issue?.code.endsWith("_CHECKPOINT")) &&
          kernel.checkpoints.cycle(request) === cycleId) kernel.checkpoints.sync(request);
      const run = publish(await engine.step(scope, onClaim), before.revision);
      if (governed && run.status === "succeeded" && request.goal === "develop" &&
          kernel.checkpoints.cycle(request) === cycleId) kernel.checkpoints.sync(request);
      return run;
    },
  };
}
