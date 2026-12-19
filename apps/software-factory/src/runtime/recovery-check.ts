import fs from "node:fs";
import path from "node:path";
import { needsNativeReconciliation } from "../engine/execution.js";
import { resourceLockPath } from "../engine/execution-nodes.js";
import { digest } from "../state/actions.js";
import { readTrace, traceStamp } from "../trace/store.js";
import { projectTrace } from "../trace/project.js";
import type { FactoryConfig, RunState, SideEffectRecord } from "../types.js";
import { inspectOwnerProcess, readRunHeartbeat } from "./watchdog.js";
import type { PoolLease } from "./pool-runtime.js";

export const PENDING_RECOVERY = "recovery.pending.json";

function fileVersion(file: string) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error("Untrusted recovery evidence");
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(".");
}

function read(file: string) {
  if (fileVersion(file)) return JSON.parse(fs.readFileSync(file, "utf8"));
}

// The observation is read-only. The caller compares it again immediately before committing.
export function recoveryCheck(dir: string, state: RunState, factoryId: string, homeDir?: string, config?: FactoryConfig) {
  const holds = new Set<string>();
  const owner = inspectOwnerProcess(dir);
  if (owner.reason !== "owner_dead") holds.add(owner.reason);
  const stamp = traceStamp(dir);
  if (!stamp) holds.add("trace_unstable");
  const versions: Record<string, unknown> = {};
  for (const name of ["state.json", "trace-owner.json", "heartbeat.json", "side-effects.json", "signals.json",
    "progress.json", "plan.json", "reconciliation.json", PENDING_RECOVERY]) {
    try { versions[name] = fileVersion(path.join(dir, name)); }
    catch { holds.add("invalid_record"); }
  }
  if (versions[PENDING_RECOVERY] || versions["reconciliation.json"]) holds.add("recovery_incomplete");
  const beat = readRunHeartbeat(dir);
  if (versions["heartbeat.json"] && (!beat || !beat.pid || beat.pid !== owner.ownerPid)) holds.add("heartbeat_conflict");

  const journal = readTrace(dir);
  const trace = projectTrace(journal.events);
  const latest = journal.events.findLast(e => e.kind === "run" && e.spanId === "run");
  if (!journal.coverage.complete || trace.issues.length || latest?.status !== "running" || latest.source !== "engine" ||
      !["run.created", "run.resumed"].includes(latest.type)) holds.add("trace_unconfirmed");
  const sent = new Set<string>();
  const remote = (provider?: string) => provider && config?.providers[provider]?.kind === "aether-a2a";
  // Durable adapter observations survive a crash between the provider reply
  // and trace finalization. A quiet journal cannot disprove a prior dispatch.
  let attempted = !!state.nativeAttempt;
  if (state.nativeAttempt && needsNativeReconciliation(state)) {
    if (state.nativeAttempt.taskRef || remote(state.nativeAttempt.providerId)) holds.add("remote_task_unconfirmed");
    else holds.add(state.nativeAttempt.sessionDigest ? "child_unconfirmed" : "dispatch_unconfirmed");
  }
  for (const ev of journal.events) {
    if (ev.kind === "dispatch" && ev.type === "dispatch.sent") {
      sent.add(ev.spanId);
      attempted = true;
    }
  }
  for (const span of trace.spans) {
    if (span.kind === "agent" && span.parentSpanId) sent.delete(span.parentSpanId);
    if (!["agent", "tool", "check", "decision"].includes(span.kind)) continue;
    if (span.kind === "agent" || span.kind === "tool") attempted = true;
    const unfinished = !span.endSeq || span.status === "unknown" || span.processExited === false ||
      ["cleanup_unconfirmed", "provider_unconfirmed", "patch_unconfirmed"].includes(span.reason ?? "");
    if (!unfinished) continue;
    if (span.source === "host") holds.add("external_action_unconfirmed");
    else if (span.taskId || remote(span.providerId) || span.tool?.startsWith("aether.")) holds.add("remote_task_unconfirmed");
    else if (span.kind === "tool" || span.kind === "check") holds.add("child_unconfirmed");
    else holds.add("dispatch_unconfirmed");
  }
  if (sent.size) holds.add("dispatch_unconfirmed");
  for (const node of state.nodes ?? []) {
    if (node.status !== "running" || !node.assignedProvider) continue;
    if (remote(node.assignedProvider)) holds.add("remote_task_unconfirmed");
    else if (!trace.spans.some(s => s.kind === "agent" && s.nodeId === node.nodeId &&
        s.providerId === node.assignedProvider && s.attempt === node.invocationCount && s.endSeq)) holds.add("dispatch_unconfirmed");
  }

  let effects = 0;
  try {
    const rows: SideEffectRecord[] | undefined = read(path.join(dir, "side-effects.json"));
    if (rows !== undefined && !Array.isArray(rows)) throw new Error();
    for (const row of rows ?? []) {
      if (row.runId !== state.runId || row.factoryId !== factoryId || row.projectId && row.projectId !== state.projectId) throw new Error();
      if (["decision_audit", "test_report", "compiled_config", "role_log"].includes(row.kind)) continue;
      effects++;
      if (row.kind === "external_action") holds.add("external_action_unconfirmed");
      else if (!["git_worktree", "git_branch", "code_diff", "build_artifact"].includes(row.kind)) throw new Error();
    }
    const signals = read(path.join(dir, "signals.json"));
    if (signals !== undefined && (!Array.isArray(signals) || signals.some(row => !row.result))) holds.add("signal_unconfirmed");
    const progress = read(path.join(dir, "progress.json"));
    if (progress !== undefined && !Array.isArray(progress?.observations)) throw new Error();
    if (progress?.observations.length) holds.add("external_action_unconfirmed");
    if (["progress.lock", "signals.lock"].some(file => fileVersion(path.join(dir, file)))) holds.add("writer_unconfirmed");
  } catch { holds.add("effects_unconfirmed"); }

  try {
    if (state.resourceId && (!homeDir || fileVersion(resourceLockPath(homeDir, state.resourceId)))) holds.add("resource_lease");
    if (homeDir) {
      const pool = read(path.join(homeDir, "pool-runtime.json"));
      if (pool !== undefined) {
        if (!Array.isArray(pool?.leases) || pool.leases.some((l: PoolLease) => !l.factoryId || !l.runId)) throw new Error();
        const leases = pool.leases.filter((item: PoolLease) => item.runId === state.runId && item.factoryId === factoryId);
        if (leases.some((item: PoolLease) => !(Date.parse(item.expiresAt) <= Date.now()))) holds.add("provider_lease");
        versions.leases = leases;
      }
    }
  } catch { holds.add("lease_unconfirmed"); }
  const blocked = [...holds].sort();
  return { holds: blocked, effects, attempted, lastSeq: journal.coverage.lastSeq,
    version: digest([stamp, versions, owner, blocked, digest(state), journal.coverage.lastSeq]) };
}
