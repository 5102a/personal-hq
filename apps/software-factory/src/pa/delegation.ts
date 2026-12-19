import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { SoftwareFactoryKernel } from "../kernel/kernel.js";
import { needsNativeReconciliation } from "../engine/execution.js";
import { loadFactoryConfig } from "../config/loader.js";
import { digest } from "../state/actions.js";
import { publishOnce } from "../verifier/evidence.js";
import { PaLedger } from "./ledger.js";
import { startPaServer, type PaGrant } from "./http.js";
import type { PaMessage, PaScope } from "./protocol.js";
import { localEvidence } from "./evidence.js";

export interface PaPlan {
  execution: "managed" | "native" | "auto";
  checks: { criterionId: string; layer: "deterministic" | "holdout"; name: string }[];
}

export interface PaDelegationOptions {
  kernel: SoftwareFactoryKernel;
  grants: () => PaGrant[];
  port?: number;
}

interface Binding extends PaPlan {
  scope: PaScope;
  requirementId: string;
  revision: number;
  sfRequirementId: string;
  specId: string;
  runId: string;
  repo: string;
  specDigest: string;
  intent: {
    goal: string;
    constraints: string[];
    acceptance: { criterionId: string; text: string }[];
    deliveryTarget: { level: string };
  };
}

function exception(category: "needs_reconciliation" | "run_failed" | "blocked_wait") {
  const messages = {
    needs_reconciliation: "SF must reconcile the original run and its evidence before another dispatch.",
    run_failed: "Execution failed. Inspect the factory receipt before revising the requirement.",
    blocked_wait: "The factory is waiting for input or authorization from the trusted host.",
  };
  return [{ id: category, category, severity: "warning", summary: messages[category] }];
}

// The caller receives only the HTTP address. The plan, execution entry point,
// project configuration, credentials and kernel stay in the trusted process.
export async function startPaDelegation({ kernel, grants, port }: PaDelegationOptions) {
  const ledger = new PaLedger(kernel.homeDir, ["local"]);
  const file = (runId: string) => {
    if (!/^pa-[0-9a-f]{40}$/.test(runId)) throw Error("Unrecognized PA run");
    return path.join(kernel.homeDir, "pa-v0.11", "bindings", runId + ".json");
  };
  const active = new Set<string>();

  function load(scope: PaScope, id: string, revision: number, runId: string) {
    const record: Binding = JSON.parse(fs.readFileSync(file(runId), "utf8"));
    const current = ledger.get(scope, id);
    if (record.runId !== runId || record.revision !== revision || record.requirementId !== id ||
        current?.runId !== runId || current.revision !== revision || !isDeepStrictEqual(current.intent, record.intent) ||
        !isDeepStrictEqual(record.scope, scope) || record.specId !== runId ||
        digest(kernel.factories.resolveSpec(scope.factoryId, record.specId).spec) !== record.specDigest) {
      throw Error("Stale PA binding");
    }
    return record;
  }

  async function evidence(binding: Binding) {
    const { scope, runId } = binding;
    const detail = await kernel.sessions.get(runId, scope.factoryId);
    const runDir = path.join(kernel.factories.getPath(scope.factoryId).runsDir, runId);
    return localEvidence(detail, binding, runDir);
  }

  async function sync(scope: PaScope, id: string) {
    const item = ledger.get(scope, id);
    if (!item) return;
    const { status, revision, runId } = item;
    const finish = (outcome: Parameters<PaLedger["finish"]>[4]) =>
      ledger.finish(scope, id, revision, runId, outcome);
    if (!runId) {
      if (status === "cancel_requested") finish({ status: "cancelled" });
      return;
    }
    const unresolved = () => finish({ status: status === "completed" ? "reopened" : "blocked",
      exceptions: exception("needs_reconciliation") });
    try {
      const binding = load(scope, id, revision, runId);
      if (active.has(runId) && status !== "cancel_requested") return;
      const ownedSession = async () => {
        const detail = await kernel.sessions.get(runId, scope.factoryId);
        for (const record of [detail.state, detail.receipt]) {
          if (record && (record.runId !== runId || record.specId !== binding.specId ||
              record.factoryId !== scope.factoryId || record.projectId !== scope.projectId ||
              record.requirementId !== binding.sfRequirementId)) throw Error("Unrelated PA session");
        }
        return detail;
      };
      let detail = await ownedSession();
      if (status === "cancel_requested" && detail.state.status !== "cancelled" &&
          ledger.claimCancellation(scope, id, revision, runId)) {
        await kernel.sessions.cancel(runId, scope.factoryId);
        detail = await ownedSession();
      }
      if (active.has(runId)) return;
      const { state, receipt } = detail;
      if (status === "cancel_requested") {
        if (state.status === "cancelled" && receipt?.status === "cancelled" && !state.nativeAttempt &&
            !state.worktreeCreated && !detail.summary.live) finish({ status: "cancelled" });
        return;
      }
      if (state.status === "running") {
        if (!detail.summary.live && detail.summary.health?.status !== "active") unresolved();
        return;
      }
      if (needsNativeReconciliation(state) || !receipt || receipt.status !== state.status) return unresolved();
      if (state.status === "passed") {
        const rows = await evidence(binding);
        if (status === "completed") {
          if (!isDeepStrictEqual(rows, item.criteria)) unresolved();
        } else if (!finish({ status: "completed", criteria: rows })) unresolved();
      } else if (status === "completed") unresolved();
      else if (state.wait) finish({ status: "blocked", exceptions: exception("blocked_wait") });
      else if (state.status === "failed_error" || state.status === "cancelled") unresolved();
      else finish({ status: "failed", exceptions: exception("run_failed") });
    } catch { unresolved(); }
  }

  async function refresh(scope: PaScope) {
    for (const item of ledger.pending(scope)) {
      if (item.status !== "accepted") await sync(scope, item.requirementId);
    }
  }

  async function dispatch(scope: PaScope, id: string, revision: number, plan: PaPlan) {
    const item = ledger.get(scope, id);
    if (item?.status !== "accepted" || item.revision !== revision) return false;
    const { factoryId, projectId, callerId } = scope;
    const authorized = () => grants().some(g => isDeepStrictEqual(g.scope, scope) &&
      g.operations.includes(revision === 1 ? "submit" : "revise"));
    if (!authorized()) throw Error("No current delegation grant");
    const intent: Binding["intent"] = item.intent;
    if (intent.deliveryTarget.level !== "local") throw Error("Only local delivery is enabled");
    const project = kernel.projects.get(projectId, factoryId).config;
    const factory = kernel.factories.getPath(factoryId);
    const config = loadFactoryConfig(factory.configPath, { homeDir: kernel.homeDir });
    if (config.runtime.commitMode !== "verify-only" || config.defaults.cleanupWorktreeOnPass) {
      throw Error("Local PA delivery requires verify-only and a retained worktree");
    }
    const repo = fs.realpathSync(path.resolve(factory.rootDir, project.target.repo));
    const ids = new Set(intent.acceptance.map(c => c.criterionId));
    for (const check of plan.checks) {
      const declared = [...(project.requiredGates?.[check.layer] ?? []), ...(project.defaults?.gates?.[check.layer] ?? [])];
      if (!ids.delete(check.criterionId) || !declared.some(c => c.name === check.name)) {
        throw Error("Unregistered or duplicate PA acceptance check");
      }
    }
    if (ids.size || !project.defaults?.scope?.allowedPaths?.length ||
        !project.defaults.riskLevel || project.defaults.gates?.review?.enabled === false ||
        project.defaults.gates?.review?.requireApprove === false) throw Error("Missing scope, risk, review or PA acceptance checks");
    const key = digest([factoryId, projectId, callerId, id, revision]).slice(0, 40);
    const runId = "pa-" + key;
    const sfRequirementId = "req-" + key;
    if (!ledger.claim(scope, id, revision, runId)) return false;
    active.add(runId);
    try {
      const { specPath, spec } = kernel.factories.createSpec(factoryId, {
        id: runId, project: projectId, requirementId: sfRequirementId, execution: { mode: plan.execution },
        title: intent.goal, goal: intent.goal, requirements: [...intent.acceptance.map(c => c.text),
          ...intent.constraints.map(text => "Constraint: " + text)],
      });
      if (spec.project !== projectId || fs.realpathSync(path.resolve(path.dirname(specPath), spec.target.repo)) !== repo ||
          spec.metadata.riskLevel !== project.defaults.riskLevel ||
          !plan.checks.every(c => spec.gates[c.layer]?.some(check => check.name === c.name))) {
        throw Error("Effective work order changed the registered project");
      }
      const binding: Binding = { scope, requirementId: id, revision, sfRequirementId, specId: runId, runId, repo,
        specDigest: digest(spec), intent, checks: plan.checks, execution: plan.execution };
      publishOnce(file(runId), JSON.stringify(binding));
      kernel.requirements.save({ projectId, requirementId: sfRequirementId, title: intent.goal,
        acceptance: intent.acceptance.map(c => c.text), specIds: [runId], requiredRunIds: [runId] }, factoryId);
      if (!authorized()) throw Error("Delegation grant revoked");
      const current = ledger.get(scope, id);
      if (current?.revision !== revision || current.runId !== runId) throw Error("Stale PA claim");
      if (current.status !== "running") {
        if (current.status === "cancel_requested") ledger.finish(scope, id, revision, runId, { status: "cancelled" });
        return false;
      }
      await kernel.sessions.start({ factoryId, specPath, runId, wait: true });
    } catch (err) {
      ledger.finish(scope, id, revision, runId, { status: "blocked", exceptions: exception("needs_reconciliation") });
      throw err;
    } finally { active.delete(runId); }
    await sync(scope, id);
    return true;
  }

  async function handle(request: PaMessage, allowed: string[]) {
    const result = ledger.handle(request, allowed.filter(op => op !== "relayDecision"));
    const { op, requirementId } = request.body;
    if (result.kind === "PAResult" && op === "cancel") await sync(request.scope, requirementId);
    // Reads never trigger dispatch, reapproval, cancellation or a ledger write.
    // If the cached proof has expired, fail closed until the host refreshes it.
    if (result.kind === "PAResult" && (op === "get" || op === "list")) {
      for (const row of op === "get" ? [result.body] : result.body.items) {
        if (row.status !== "completed") continue;
        const current = ledger.get(request.scope, row.requirementId);
        const binding = load(request.scope, row.requirementId, row.revision, current.runId);
        const rows = await evidence(binding);
        if (current.status !== "completed" || !isDeepStrictEqual(rows, row.criteria ?? current.criteria) ||
            !isDeepStrictEqual(current, ledger.get(request.scope, row.requirementId))) throw Error("Stale local evidence");
      }
    }
    return result;
  }

  const server = await startPaServer({ port, grants, handle });
  let closed = false;
  return { url: server.url, dispatch, refresh,
    pending(scope: PaScope) {
      return ledger.pending(scope).filter(v => v.status === "accepted")
        .map(v => ledger.get(scope, v.requirementId));
    },
    async close() { if (!closed) { closed = true; await server.close(); } },
  };
}
