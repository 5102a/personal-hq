import fs from "node:fs";
import { readTrace } from "../trace/store.js";
import { preapproval } from "../delivery/approvals.js";
import { readAuthorization, strictApproval, type Authorization } from "../state/authorization.js";
import { latestPasses, waitingActions } from "../delivery/availability.js";
import { inspectRunHealth } from "../runtime/watchdog.js";
import { readRounds, sha256 } from "../verifier/evidence.js";
import path from "node:path";
import type {
  FactoryConfig,
  RunReceipt,
  RunState,
  SessionDetail,
  SessionLogFile,
  SessionSummary,
} from "../types.js";
import { interventionCount, runProgress } from "../state/progress.js";
import { revisionDiff } from "../workspace/revision.js";
import { getWorktreeDiff } from "../workspace/git-worktree.js";
import { readSessionEvents } from "./event-bus.js";

export function resolveRunsDirForConfig(
  config: FactoryConfig,
  configPath: string,
  runsDirOverride?: string
): string {
  if (runsDirOverride && runsDirOverride.trim()) {
    return path.resolve(runsDirOverride);
  }
  const configDir = path.dirname(path.resolve(configPath));
  return path.isAbsolute(config.runtime.runsDir)
    ? config.runtime.runsDir
    : path.resolve(configDir, config.runtime.runsDir);
}

export function listSessionSummariesInRunsDir(
  factoryId: string,
  runsDir: string,
  activeRunIds: ReadonlySet<string>,
  homeDir?: string
): SessionSummary[] {
  if (!fs.existsSync(runsDir)) return [];
  const entries = fs
    .readdirSync(runsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory());

  const summaries: SessionSummary[] = [];
  const waiting: Array<{ dir: string; state: RunState; summary: SessionSummary }> = [];
  for (const dir of entries) {
    const stateFile = path.join(runsDir, dir.name, "state.json");
    if (!fs.existsSync(stateFile)) continue;
    try {
      const st = JSON.parse(fs.readFileSync(stateFile, "utf8")) as RunState;
      summaries.push({
        sessionId: st.runId || dir.name,
        interventionCount: interventionCount(path.join(runsDir, dir.name), st),
        factoryId: st.factoryId || factoryId,
        ...(st.projectId ? { projectId: st.projectId } : {}),
        ...(st.pipelineId ? { pipelineId: st.pipelineId } : {}),
        specId: st.specId,
        requirementId: st.requirementId ?? st.specId,
        wait: st.wait,
        specPath: st.specPath,
        status: st.status,
        revision: st.revision,
        health: inspectRunHealth(path.join(runsDir, dir.name), st, activeRunIds.has(st.runId || dir.name), homeDir),
        currentStage: st.currentStage,
        approved: st.approved,
        repairRound: st.repairRound,
        startedAt: st.startedAt,
        updatedAt: st.updatedAt,
        commitSha: st.commitSha,
        providersUsed: Array.from(new Set(st.providersUsed ?? [])),
        error: st.error,
        live: activeRunIds.has(st.runId || dir.name),
      });
      if (st.status === "paused_for_approval") {
        waiting.push({ dir: path.join(runsDir, dir.name), state: st, summary: summaries.at(-1)! });
      }
    } catch {
      // Skip corrupt or incomplete run directories
    }
  }

  const passes = latestPasses(summaries);
  for (const item of waiting) item.summary.actions = waitingActions(item.dir, item.state, passes);
  return summaries.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

export function listSessionLogs(runDir: string): SessionLogFile[] {
  const logsDir = path.join(runDir, "logs");
  if (!fs.lstatSync(logsDir, { throwIfNoEntry: false })?.isDirectory()) return [];
  const files: SessionLogFile[] = [];
  for (const ent of fs.readdirSync(logsDir, { withFileTypes: true })) {
    if (!ent.isFile() || /^(?:holdout-|\.pending-)/i.test(ent.name)) continue;
    const full = path.join(logsDir, ent.name);
    const stat = fs.statSync(full);
    files.push({
      name: ent.name,
      sizeBytes: stat.size,
      updatedAt: stat.mtime.toISOString(),
    });
  }
  return files.sort((a, b) => a.name.localeCompare(b.name));
}

export function readSessionLogSafe(runDir: string, logName: string, maxChars = 64_000): string {
  if (!logName || /^(?:holdout-|\.pending-)/i.test(logName) || logName.includes("/") || logName.includes("\\") || logName.includes("..")) {
    throw new Error(`Invalid log file name: ${logName}`);
  }
  const logsDir = path.resolve(runDir, "logs");
  let target = path.resolve(logsDir, logName);
  // Keep the old read API without publishing a mutable alias or linking one file over another.
  if (/^det-[a-zA-Z0-9_-]+[.]log$/.test(logName) && !fs.lstatSync(target, { throwIfNoEntry: false })) {
    const state = JSON.parse(fs.readFileSync(path.join(runDir, "state.json"), "utf8")) as RunState;
    const latest = readRounds(runDir, state).at(-1);
    const matches = latest?.checks.filter(c => c.layer === "deterministic" &&
      "det-" + c.name.replace(/[^a-zA-Z0-9-_]+/g, "_") + ".log" === logName);
    if (matches?.length === 1 && matches[0]?.logPath) {
      logName = matches[0].logPath;
      target = path.resolve(logsDir, logName);
    }
  }
  if (!target.startsWith(logsDir + path.sep)) {
    throw new Error(`Log path escapes logs directory: ${logName}`);
  }
  if (!fs.lstatSync(logsDir, { throwIfNoEntry: false })?.isDirectory() ||
      !fs.lstatSync(target, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Log file not found: ${logName}`);
  }
  const bytes = fs.readFileSync(target);
  const expected = /^det-r\d+-c\d+-[a-f0-9-]+-([a-f0-9]{64})\.log$/i.exec(logName)?.[1];
  if (expected && sha256(bytes) !== expected) throw new Error("Check log digest mismatch");
  const content = bytes.toString("utf8");
  if (content.length <= maxChars) return content;
  return `${content.slice(0, maxChars)}\n\n... [truncated ${content.length - maxChars} chars]`;
}

export async function loadSessionDetail(opts: {
  skipExtras?: boolean;
  homeDir?: string;
  factoryId: string;
  config: FactoryConfig;
  runDir: string;
  live: boolean;
}): Promise<SessionDetail> {
  const statePath = path.join(opts.runDir, "state.json");
  if (!fs.existsSync(statePath)) {
    throw new Error(`Session state not found in ${opts.runDir}`);
  }
  const state = JSON.parse(fs.readFileSync(statePath, "utf8")) as RunState;
  if (strictApproval(state, opts.config)) state.approvalProvenance = "strict";
  const receiptPath = path.join(opts.runDir, "receipt.json");
  const receipt = fs.existsSync(receiptPath)
    ? (JSON.parse(fs.readFileSync(receiptPath, "utf8")) as RunReceipt)
    : null;
  const events = opts.skipExtras ? [] : readSessionEvents(opts.runDir, 0);
  const logs = opts.skipExtras ? [] : listSessionLogs(opts.runDir);

  let diffSnippet: string | null = null;
  if (!opts.skipExtras && state.revision && state.lastReview) {
    try {
      const diff = await revisionDiff(state.targetRepo, state.revision);
      diffSnippet = diff.length > 16_000 ? diff.slice(0, 16_000) + "\n… [truncated]" : diff;
    } catch { /* Old objects may no longer be available locally. */ }
  } else if (!opts.skipExtras && state.worktreeCreated !== false && state.worktreePath && fs.existsSync(state.worktreePath)) {
    try {
      const diff = await getWorktreeDiff(state.worktreePath, 16_000, {
        silentExecMode: opts.config.runtime.silentExecMode,
        pythonwPath: opts.config.runtime.pythonwPath,
      });
      diffSnippet = diff.trim().length > 0 ? diff : null;
    } catch {
      diffSnippet = null;
    }
  }

  const progress = runProgress(opts.runDir, state, receipt);
  if (state.approved && receipt?.riskLevel === "yellow" && !state.approvalHistory?.some(row => row.scope === "resume:yellow-gate") &&
      readTrace(opts.runDir).events.some(e => e.type === "approval.preapproved" && e.source === "engine")) {
    (state.approvalHistory ??= []).push(preapproval(state));
  }
  const verifyRecord = (row: { authorization?: Authorization }) => {
    if (!row.authorization) return;
    try {
      const current = readAuthorization(opts.runDir, row.authorization.requestDigest);
      row.authorization = current?.grantRef === row.authorization.grantRef ? current : undefined;
    } catch {
      delete row.authorization;
    }
  };
  for (const row of state.approvalHistory ?? []) {
    verifyRecord(row);
    if (row.status === "approved" || row.status === "rejected") row.provenance = row.authorization ? "verified" : "unverified";
  }
  for (const row of progress.observations) verifyRecord(row);
  const summary: SessionSummary = {
    interventionCount: progress.interventionCount,
    sessionId: state.runId,
    factoryId: state.factoryId || opts.factoryId,
    ...(state.projectId ? { projectId: state.projectId } : {}),
    ...(state.pipelineId ? { pipelineId: state.pipelineId } : {}),
    specId: state.specId,
    requirementId: state.requirementId ?? state.specId,
    wait: state.wait,
    specPath: state.specPath,
    status: state.status,
    revision: state.revision,
    health: inspectRunHealth(opts.runDir, state, opts.live, opts.homeDir),
    actions: state.status === "paused_for_approval" ? waitingActions(opts.runDir, state) : undefined,
    currentStage: state.currentStage,
    approved: state.approved,
    repairRound: state.repairRound,
    startedAt: state.startedAt,
    updatedAt: state.updatedAt,
    commitSha: state.commitSha,
    providersUsed: Array.from(new Set(state.providersUsed ?? [])),
    error: state.error,
    live: opts.live,
  };

  return {
    summary,
    progress,
    state,
    receipt,
    events,
    logs,
    ...(!opts.skipExtras && { verificationRounds: readRounds(opts.runDir, state) }),
    diffSnippet,
  };
}
