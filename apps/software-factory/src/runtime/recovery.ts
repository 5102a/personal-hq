import fs from "node:fs";
import path from "node:path";
import { completedRemoteTurn, inspectTurn, sealTurn } from "../engine/native-checkpoint.js";
import { runSnapshot } from "../engine/snapshot.js";
import {
  loadFactoryConfig,
  resolveEffectiveWorkOrder,
} from "../config/loader.js";
import { recoveryCheck, PENDING_RECOVERY } from "./recovery-check.js";
import { inspectOwnerProcess } from "./watchdog.js";
import { digest } from "../state/actions.js";
import { claimApproval, opaqueRef, validDecisionExpiry } from "../state/authorization.js";
import { publishOnce } from "../verifier/evidence.js";
import { loadRunState, saveRunState, writeRunReceipt } from "../engine/gate.js";
import { resolveInputs } from "../engine/inputs.js";
import type { SoftwareFactoryKernel } from "../kernel/kernel.js";
import { waitSpanId, traceReceipt } from "../trace/runtime.js";
import { appendTrace, freezeLegacyBeforeMutation, readTrace } from "../trace/store.js";
import type {
  FactoryConfig,
  RunReceipt,
  RunState,
  RunStatus,
  StageName,
} from "../types.js";
import { getChangedFiles, getWorktreeDiff, resolveBase } from "../workspace/git-worktree.js";

export const RECONCILIATION_FILENAME = "reconciliation.json";

export type SuggestedReconciliationAction = "replan" | "discard_and_retry" | "manual_takeover";

export interface RecoveryHost {
  /** Independent, read-only evidence that every outstanding effect in this snapshot has stopped or settled. */
  readSettlement(request: { factoryId: string; runId: string; snapshotDigest: string; lastSeq: number; holds: string[] }):
    Promise<{ snapshotDigest: string; evidenceRef: string; settled: true; expiresAt: string } | undefined>;
}

export interface ReconciliationReport {
  settlementRef?: string;
  runId: string;
  factoryId: string;
  classification: "needs_reconciliation";
  reason: string;
  dirtyFiles: string[];
  sideEffectsCount: number;
  lastStage: StageName;
  suggestedActions: SuggestedReconciliationAction[];
  detectedAt: string;
}

export interface ReconcileRunOptions {
  recoveryHost?: RecoveryHost;
  expectedSnapshot?: string;
  homeDir?: string;
  configPath?: string;
  runDir: string;
  factoryId?: string;
  config?: FactoryConfig;
  projectsDir?: string;
  pipelinesDir?: string;
  activeRunIds?: ReadonlySet<string>;
  now?: () => Date;
  dryRun?: boolean;
}

export interface ReconcileRunResult {
  snapshotDigest?: string;
  proposedStatus?: RunStatus;
  /** A verified checkpoint always requires explicit takeover, including at startup. */
  continuation?: "verify" | "repair" | "patch";
  lastSeq?: number;
  mode?: FactoryConfig["runtime"]["recoveryMode"];
  holds: string[];
  canApply: boolean;
  applied: boolean;
  runId: string;
  factoryId: string;
  runDir: string;
  previousStatus: RunStatus;
  newStatus: RunStatus;
  classification:
    | "safe_auto_resume"
    | "native_resume_ready"
    | "needs_reconciliation"
    | "skipped_live"
    | "skipped_non_running";
  reason: string;
  reconciliationPath?: string;
  report?: ReconciliationReport;
}

export interface ReconcileStartupOptions {
  factoryIds?: string[];
  activeRunIds?: ReadonlySet<string>;
  now?: () => Date;
  dryRun?: boolean;
}

export interface ReconcileStartupSummary {
  scannedFactories: string[];
  scannedRuns: number;
  safeAutoResume: ReconcileRunResult[];
  nativeResumeReady: ReconcileRunResult[];
  needsReconciliation: ReconcileRunResult[];
  skippedLive: ReconcileRunResult[];
  errors: Array<{ factoryId: string; runId?: string; error: string }>;
}

export function readReconciliationReport(runDir: string): ReconciliationReport | null {
  const filePath = path.join(runDir, RECONCILIATION_FILENAME);
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<ReconciliationReport>;
    if (
      parsed &&
      parsed.classification === "needs_reconciliation" &&
      typeof parsed.runId === "string" &&
      typeof parsed.reason === "string"
    ) {
      return parsed as ReconciliationReport;
    }
  } catch {
    // Fallback below if corrupt
  }
  return null;
}

export function hasReconciliationMarker(
  runDir: string,
  state?: { error?: string | null; wait?: RunState["wait"] }
): boolean {
  if (fs.lstatSync(path.join(runDir, PENDING_RECOVERY), { throwIfNoEntry: false })) return true;
  if (fs.existsSync(path.join(runDir, RECONCILIATION_FILENAME))) {
    const report = readReconciliationReport(runDir);
    if (!report || report.classification === "needs_reconciliation") return true;
  }
  if (typeof state?.error === "string" && state.error.startsWith("needs_reconciliation")) {
    return true;
  }
  if (state?.wait?.gaps?.some((g) => g.inputs.includes("needs_reconciliation"))) {
    return true;
  }
  return false;
}

function readInputs(dir: string, state: RunState, config: FactoryConfig, opts: ReconcileRunOptions) {
  const configDir = path.dirname(state.configPath);
  const resolved = resolveEffectiveWorkOrder(state.specPath, config, {
    projectsDir: opts.projectsDir ?? path.join(configDir, "projects"),
    pipelinesDir: opts.pipelinesDir ?? path.join(configDir, "pipelines"),
  });
  const { spec, project, pipeline } = resolved;
  if (spec.metadata.id !== state.specId || resolved.projectId !== state.projectId ||
      resolved.pipelineId !== state.pipelineId || path.resolve(path.dirname(state.specPath), spec.target.repo) !== state.targetRepo ||
      (spec.target.baseBranch && spec.target.baseBranch !== state.baseBranch)) throw new Error("Run scope changed");
  const inputs = resolveInputs(spec, project);
  const snapshot = runSnapshot(state, spec, config, pipeline);
  const planFile = path.join(dir, "plan.json");
  const plan = fs.existsSync(planFile) ? JSON.parse(fs.readFileSync(planFile, "utf8")) : null;
  const stale = (state.inputDigest && state.inputDigest !== snapshot) ||
    Object.entries(state.inputVersions ?? {}).some(([id, version]) => version !== inputs.versions[id]) ||
    digest(plan) !== digest(state.plan ?? null) || inputs.gaps.length > 0;
  const gate = pipeline?.decisionGates?.intake ?? config.decisionGates?.intake;
  const pendingGate = gate && config.decisionUnits && Object.keys(config.decisionUnits).length &&
    !state.nodes?.some(n => n.nodeId === "decision:intake" && n.status === "passed");
  return { spec, snapshot, inputs, stale, pendingGate, version: digest([snapshot, inputs, plan, config.runtime.recoveryMode]) };
}

async function inspectWorktree(state: RunState, config: FactoryConfig) {
  const dir = state.worktreePath;
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return { dirtyFiles: [], version: undefined };
  if (!stat.isDirectory()) throw new Error("Invalid worktree");
  const head = await resolveBase(dir, "HEAD", config.runtime);
  const dirtyFiles = await getChangedFiles(dir, config.runtime);
  const diff = await getWorktreeDiff(dir, Infinity, config.runtime, dirtyFiles);
  return { dirtyFiles, version: digest([head, dirtyFiles, diff, stat.dev, stat.ino]) };
}

async function inspectRecovery(opts: ReconcileRunOptions) {
  const dir = path.resolve(opts.runDir);
  const state = loadRunState(dir);
  const factoryId = state.factoryId ?? opts.factoryId ?? path.basename(path.dirname(state.configPath));
  const { runId, status } = state;
  if (runId !== path.basename(dir) || (opts.factoryId && opts.factoryId !== factoryId) ||
      (opts.configPath && path.resolve(opts.configPath) !== state.configPath) || !fs.lstatSync(dir).isDirectory() ||
      !fs.lstatSync(path.join(dir, "state.json")).isFile()) throw new Error("Wrong recovery scope");
  const result: ReconcileRunResult = {
    runId, factoryId, runDir: dir, previousStatus: status, newStatus: status,
    classification: "skipped_non_running", reason: "Run is not running", canApply: false, applied: false, holds: [],
  };
  if (status !== "running") return { result };
  const owner = inspectOwnerProcess(dir);
  if (opts.activeRunIds?.has(runId) || owner.ownerAlive) {
    result.classification = "skipped_live";
    result.reason = "Run is still owned by an active execution";
    return { result };
  }

  const config = loadFactoryConfig(state.configPath, { homeDir: opts.homeDir });
  const mode = config.runtime.recoveryMode ?? "manual";
  const initial = recoveryCheck(dir, state, factoryId, opts.homeDir, config);
  const holds = new Set(initial.holds);
  if (!opts.homeDir) holds.add("lease_scope_missing");
  if (mode === "inspect") holds.add("writes_disabled");
  const reasons: string[] = [];
  const scope = { homeDir: opts.homeDir!, runDir: dir, state, config };
  const remote = opts.homeDir && holds.size === 1 && holds.has("remote_task_unconfirmed")
    ? await completedRemoteTurn(scope) : undefined;
  if (remote) holds.delete("remote_task_unconfirmed");
  const native = !!state.nativeCheckpoint || !!remote;
  const verifyTurn = async () => {
    if (!state.nativeCheckpoint) return;
    if (!opts.homeDir) throw new Error("Missing native recovery home");
    return inspectTurn({ homeDir: opts.homeDir, state, runDir: dir, config });
  };
  if (native) {
    try {
      const verified = await verifyTurn();
      result.continuation = remote?.phase ?? verified?.phase;
    } catch { holds.add("native_checkpoint_invalid"); }
  }
  if (holds.has("remote_task_unconfirmed")) reasons.push("in-flight remote A2A task detected");
  if (!native && state.currentStage !== "plan" && state.currentStage !== "intake") reasons.push("interrupted after planning");
  if (!native && (state.worktreeCreated || state.commitSha || state.repairRound || state.plan || initial.attempted ||
      state.providersUsed?.length)) reasons.push("prior execution cannot be replayed");
  if (!native && initial.effects) reasons.push("recorded " + initial.effects + " mutating side-effect(s)");
  if (hasReconciliationMarker(dir, state)) holds.add("recovery_incomplete");
  if (fs.existsSync(path.join(dir, "receipt.json"))) {
    const prior: RunReceipt = JSON.parse(fs.readFileSync(path.join(dir, "receipt.json"), "utf8"));
    if (prior.runId !== runId || prior.factoryId !== state.factoryId || prior.projectId !== state.projectId ||
        !["paused_for_approval", "waiting_inputs"].includes(prior.status)) holds.add("receipt_conflict");
    if (!native) reasons.push("an earlier waiting receipt exists");
  }
  let inputs: ReturnType<typeof readInputs> | undefined;
  try {
    inputs = readInputs(dir, state, config, opts);
    if (inputs.stale) reasons.push("inputs, permissions or plan changed");
    if (inputs.pendingGate) reasons.push("incomplete intake decision gate");
    if (inputs.spec.metadata.riskLevel === "red") reasons.push("red-gate work order");
  } catch { holds.add("inputs_unconfirmed"); }

  let dirtyFiles: string[] = [];
  let worktree: string | undefined;
  let base: string | undefined;
  try {
    if (!state.baseSha || !state.baseBranch) throw new Error();
    base = await resolveBase(state.targetRepo, state.baseBranch, config.runtime);
    if (base !== state.baseSha) reasons.push("Base branch HEAD changed since run started");
  } catch { holds.add("base_unconfirmed"); }
  try {
    ({ dirtyFiles, version: worktree } = await inspectWorktree(state, config));
    if (worktree) {
      if (!native) reasons.push(dirtyFiles.length ? "worktree has uncommitted changes" : "existing worktree requires inspection");
    } else if (state.worktreeCreated) holds.add("worktree_missing");
  } catch { holds.add("worktree_unconfirmed"); }

  const unresolved = [...holds].sort();
  let settlement: { evidenceRef: string; expiresAt: string } | undefined;
  const provable = ["dispatch_unconfirmed", "child_unconfirmed", "remote_task_unconfirmed", "external_action_unconfirmed"];
  if (opts.recoveryHost && unresolved.length && unresolved.every(item => provable.includes(item))) {
    const snapshotDigest = digest([factoryId, runId, initial.version, inputs?.version, base, worktree, unresolved]);
    const proof = await opts.recoveryHost.readSettlement({ factoryId, runId, snapshotDigest,
      lastSeq: initial.lastSeq, holds: [...unresolved] });
    if (proof?.settled === true && proof.snapshotDigest === snapshotDigest && opaqueRef(proof.evidenceRef) &&
        validDecisionExpiry(proof.expiresAt)) {
      settlement = { evidenceRef: proof.evidenceRef, expiresAt: proof.expiresAt };
      reasons.push("host confirmed prior effects, do not re-dispatch");
      holds.clear();
    }
  }
  const verify = () => {
    if (settlement && !validDecisionExpiry(settlement.expiresAt)) throw new Error("Stale recovery evidence");
    const current = loadRunState(dir);
    const next = recoveryCheck(dir, current, factoryId, opts.homeDir, config);
    if (next.version !== initial.version || opts.activeRunIds?.has(runId)) throw new Error("Stale recovery snapshot: execution changed");
    if (inputs && readInputs(dir, current, loadFactoryConfig(state.configPath, { homeDir: opts.homeDir }), opts).version !== inputs.version) {
      throw new Error("Stale recovery snapshot: inputs changed");
    }
  };
  verify();
  result.holds = [...holds].sort();
  result.lastSeq = initial.lastSeq;
  result.mode = mode;
  result.canApply = !holds.size;
  const safe = !reasons.length && !holds.size;
  result.classification = !safe ? "needs_reconciliation" : native ? "native_resume_ready" : "safe_auto_resume";
  result.proposedStatus = holds.size ? "running" : safe ? "waiting_inputs" : "failed_error";
  result.reason = safe ? native ? "Verified native checkpoint. Explicit resume continues the original turn without a new goal."
    : "Owner exited before dispatch. Recheck admission before resuming."
    : [...reasons, ...result.holds].join(", ");
  result.snapshotDigest = digest([factoryId, runId, initial.version, inputs?.version, base, worktree, result.proposedStatus, result.holds, settlement, remote]);
  if (!safe) {
    result.report = { factoryId, runId, ...(settlement && { settlementRef: settlement.evidenceRef }), classification: "needs_reconciliation", reason: result.reason,
      lastStage: state.currentStage, dirtyFiles, sideEffectsCount: initial.effects,
      suggestedActions: holds.size ? ["manual_takeover"] : ["replan", "discard_and_retry", "manual_takeover"],
      detectedAt: (opts.now?.() ?? new Date()).toISOString() };
  }
  const recheck = async () => {
    await verifyTurn();
    if (remote && digest(remote) !== digest(await completedRemoteTurn(scope) ?? null)) throw new Error("Stale recovery snapshot: Hub result changed");
    if ((await inspectWorktree(state, config)).version !== worktree ||
        await resolveBase(state.targetRepo, state.baseBranch, config.runtime) !== base) {
      throw new Error("Stale recovery snapshot: Git state changed");
    }
    verify();
  };
  return { result, state, inputs, recheck, remote, scope, dirtyFiles };
}

async function applyRecovery(opts: ReconcileRunOptions, expected: string, startup: boolean) {
  const dir = path.resolve(opts.runDir);
  const release = claimApproval(dir);
  try {
    const { result, state, inputs, recheck, remote, scope, dirtyFiles } = await inspectRecovery(opts);
    if (expected !== result.snapshotDigest || !state || !recheck) throw new Error("Stale recovery snapshot");
    if (!result.canApply || !inputs || (startup && result.mode !== "startup")) throw new Error("Unconfirmed recovery. Keep the scheduling slot.");
    const now = (opts.now?.() ?? new Date()).toISOString();
    const ownerPath = path.join(dir, "trace-owner.json");
    const owner = fs.readFileSync(ownerPath, "utf8");
    const marker = path.join(dir, PENDING_RECOVERY);
    const receiptPath = path.join(dir, "receipt.json");
    const oldReceipt = fs.existsSync(receiptPath) ? fs.readFileSync(receiptPath, "utf8") : undefined;
    await recheck();
    // A partial transition must remain visibly blocked even if receipt publication fails.
    publishOnce(marker, JSON.stringify({ runId: state.runId, expected, previousStatus: state.status, at: now }));
    if (oldReceipt) publishOnce(path.join(dir, "recovery", expected + ".receipt.json"), oldReceipt);
    if (!freezeLegacyBeforeMutation(dir)) throw new Error("Unable to preserve recovery history");
    const report = result.report;
    if (report || (!state.nativeCheckpoint && !remote)) state.approved = false;
    for (const node of state.nodes ?? []) {
      if (node.status !== "running") continue;
      node.status = report ? "failed" : "pending";
      if (report) { node.finishedAt = now; node.error = "needs_reconciliation: " + result.reason; }
    }
    if (report) {
      result.reconciliationPath = path.join(dir, RECONCILIATION_FILENAME);
      publishOnce(result.reconciliationPath, JSON.stringify(report));
      state.status = "failed_error";
      state.error = "needs_reconciliation: " + result.reason;
    } else {
      state.status = "waiting_inputs";
      if (!state.nativeCheckpoint && !remote) state.currentStage = "plan";
      state.error = null;
      state.wait = { reason: startup ? "resources" : "recovery", since: now,
        gaps: [{ owner: "host", inputs: [startup ? "startup_recovery" : "explicit_resume"] }] };
      state.inputDigest = inputs.snapshot;
      state.inputVersions = inputs.inputs.versions;
      if (remote && scope) await sealTurn(scope, remote);
    }
    saveRunState(dir, state);
    const receipt = writeRunReceipt(dir, state, inputs.spec, dirtyFiles ?? [], []);
    const spanId = state.wait ? waitSpanId(state.wait) : "recovery:" + expected.slice(0, 24);
    if (!appendTrace(dir, { source: "recovery", sourceEventId: "recovery:" + expected, spanId,
      parentSpanId: "run", occurredAt: now, inputDigest: expected, stage: state.currentStage,
      ...(report?.settlementRef && { evidenceRefs: [report.settlementRef] }),
      kind: state.wait ? "wait" : "decision", type: state.wait ? "wait.started" : "recovery.confirmed",
      reason: state.wait?.reason ?? "needs_reconciliation", status: state.wait ? "waiting" : "confirmed" })) {
      throw new Error("Recovery trace not committed");
    }
    traceReceipt(dir, receipt, undefined, [spanId], report ? "needs_reconciliation" : undefined);
    const committed = readTrace(dir);
    if (!committed.coverage.complete || !committed.events.findLast(e => e.kind === "run" && e.spanId === "run")
        ?.evidenceRefs?.includes("receipt:" + digest(receipt))) throw new Error("Recovery receipt trace not committed");
    if (!fs.lstatSync(ownerPath).isFile() || fs.readFileSync(ownerPath, "utf8") !== owner ||
        inspectOwnerProcess(dir).reason !== "owner_dead") throw new Error("Owner changed during recovery");
    fs.unlinkSync(ownerPath);
    fs.unlinkSync(marker);
    return { ...result, applied: true, newStatus: state.status };
  } finally { release(); }
}

export async function reconcileRun(opts: ReconcileRunOptions): Promise<ReconcileRunResult> {
  if (opts.dryRun !== false) return (await inspectRecovery(opts)).result;
  if (!opts.expectedSnapshot || !/^[0-9a-f]{64}$/.test(opts.expectedSnapshot)) throw new Error("Recovery preflight snapshot required");
  return applyRecovery(opts, opts.expectedSnapshot, false);
}

export async function reconcileOnStartup(
  kernel: SoftwareFactoryKernel,
  opts?: ReconcileStartupOptions
): Promise<ReconcileStartupSummary> {
  const factories = kernel.factories
    .list()
    .filter((f) => f.enabled && f.valid && (!opts?.factoryIds || opts.factoryIds.includes(f.id)));

  const summary: ReconcileStartupSummary = {
    scannedFactories: factories.map((f) => f.id),
    scannedRuns: 0,
    safeAutoResume: [],
    nativeResumeReady: [],
    needsReconciliation: [],
    skippedLive: [],
    errors: [],
  };

  for (const factory of factories) {
    let config: FactoryConfig | undefined;
    try {
      config = loadFactoryConfig(factory.configPath, { homeDir: kernel.homeDir });
    } catch (err) {
      summary.errors.push({
        factoryId: factory.id,
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    if (!fs.existsSync(factory.runsDir)) continue;
    const liveIds = new Set<string>(opts?.activeRunIds ?? []);
    for (const s of kernel.sessions.list({ factoryId: factory.id })) {
      if (s.live) liveIds.add(s.sessionId);
    }

    const entries = fs.readdirSync(factory.runsDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const runDir = path.join(factory.runsDir, ent.name);
      if (!fs.existsSync(path.join(runDir, "state.json"))) continue;

      try {
        const state = loadRunState(runDir);
        if (state.status !== "running") continue;
        summary.scannedRuns += 1;

        const request = {
          runDir, homeDir: kernel.homeDir, configPath: factory.configPath,
          factoryId: factory.id,
          config,
          projectsDir: factory.projectsDir,
          pipelinesDir: factory.pipelinesDir,
          activeRunIds: liveIds,
          now: opts?.now,
          dryRun: true,
        };
        let res = await reconcileRun(request);
        if (!state.nativeCheckpoint && !state.nativeAttempt?.taskRef && !opts?.dryRun && config.runtime.recoveryMode === "startup" && res.canApply && res.snapshotDigest) {
          res = await applyRecovery(request, res.snapshotDigest, true);
        }

        if (res.classification === "native_resume_ready") {
          summary.nativeResumeReady.push(res);
        } else if (res.classification === "safe_auto_resume") {
          summary.safeAutoResume.push(res);
        } else if (res.classification === "needs_reconciliation") {
          summary.needsReconciliation.push(res);
        } else if (res.classification === "skipped_live") {
          summary.skippedLive.push(res);
        }
      } catch (err) {
        summary.errors.push({
          factoryId: factory.id,
          runId: ent.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return summary;
}
