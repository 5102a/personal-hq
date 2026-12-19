import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadContextSnippets } from "../adapters/prompts.js";
import { resolveRoleDefinition } from "../config/loader.js";
import { matchesExecution } from "./execution.js";
import { digest } from "../state/actions.js";
import type { FactoryConfig, PipelineConfig, RunState, WorkOrder } from "../types.js";

// Only a digest of the private verifier participates in the approval snapshot.
function holdoutDigest(configDir: string, id: string) {
  const root = path.join(configDir, "holdout");
  const dir = path.join(root, id);
  if (!fs.existsSync(dir)) return;
  if (!fs.lstatSync(root).isDirectory() || !fs.lstatSync(dir).isDirectory()) throw new Error("Invalid holdout directory");
  const hash = createHash("sha256");
  function visit(current: string) {
    for (const name of fs.readdirSync(current).sort()) {
      const file = path.join(current, name);
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) visit(file);
      else if (stat.isFile()) {
        hash.update(JSON.stringify([path.relative(dir, file), stat.mode, stat.size])).update(fs.readFileSync(file));
      } else throw new Error("Unsupported holdout entry");
    }
  }
  visit(dir);
  return hash.digest("hex");
}

export function effectiveRoles(state: RunState, spec: WorkOrder, config: FactoryConfig) {
  const resolve = (stage: "planner" | "builder" | "reviewer") => {
    const role = spec.pipeline?.roles?.[stage] ?? stage;
    return resolveRoleDefinition(
      config, role, spec.pipeline?.roleOverrides?.[role] ?? spec.pipeline?.roleOverrides?.[stage],
      path.dirname(state.configPath),
      { pipelineEffort: spec.pipeline?.reasoningEffort, runtimeEffortOverride: state.reasoningEffortOverride }
    );
  };
  return { plannerDef: resolve("planner"), builderDef: resolve("builder"), reviewerDef: resolve("reviewer") };
}

export function runSnapshot(state: RunState, spec: WorkOrder, config: FactoryConfig, pipeline?: PipelineConfig) {
  // Host inventory can change while a run waits. Role and policy changes still invalidate the plan.
  const { resources, recoveryMode, ...runtime } = config.runtime;
  return digest({
    spec, config: { ...config, runtime }, pipeline, workflowVersion: state.workflowVersion, runId: state.runId, factory: state.factoryId, specPath: state.specPath,
    repo: fs.realpathSync(state.targetRepo), baseBranch: state.baseBranch, baseSha: state.baseSha,
    revision: state.revision, branch: state.worktreeBranch, path: state.worktreePath, plan: state.plan,
    // Spec and revision already determine the selection. Keep valid historical digests stable.
    executionMismatch: matchesExecution(state, spec) ? undefined : state.execution ?? null,
    previewPending: state.previewPending,
    roles: effectiveRoles(state, spec, config),
    privateChecks: state.revision && spec.gates.holdout?.some(h => h.type === "command")
      ? holdoutDigest(path.dirname(state.configPath), spec.metadata.id) : undefined,
    context: state.revision ? undefined : loadContextSnippets(state.targetRepo, spec.intent.contextFiles),
  });
}
