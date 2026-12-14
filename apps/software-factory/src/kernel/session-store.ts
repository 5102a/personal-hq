import fs from "node:fs";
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
  activeRunIds: ReadonlySet<string>
): SessionSummary[] {
  if (!fs.existsSync(runsDir)) return [];
  const entries = fs
    .readdirSync(runsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory());

  const summaries: SessionSummary[] = [];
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
    } catch {
      // Skip corrupt or incomplete run directories
    }
  }

  return summaries.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

export function listSessionLogs(runDir: string): SessionLogFile[] {
  const logsDir = path.join(runDir, "logs");
  if (!fs.existsSync(logsDir)) return [];
  const files: SessionLogFile[] = [];
  for (const ent of fs.readdirSync(logsDir, { withFileTypes: true })) {
    if (!ent.isFile()) continue;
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
  if (!logName || logName.includes("/") || logName.includes("\\") || logName.includes("..")) {
    throw new Error(`Invalid log file name: ${logName}`);
  }
  const logsDir = path.resolve(runDir, "logs");
  const target = path.resolve(logsDir, logName);
  if (!target.startsWith(logsDir + path.sep)) {
    throw new Error(`Log path escapes logs directory: ${logName}`);
  }
  if (!fs.existsSync(target)) {
    throw new Error(`Log file not found: ${logName}`);
  }
  const content = fs.readFileSync(target, "utf8");
  if (content.length <= maxChars) return content;
  return `${content.slice(0, maxChars)}\n\n... [truncated ${content.length - maxChars} chars]`;
}

export async function loadSessionDetail(opts: {
  skipExtras?: boolean;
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
  const receiptPath = path.join(opts.runDir, "receipt.json");
  const receipt = fs.existsSync(receiptPath)
    ? (JSON.parse(fs.readFileSync(receiptPath, "utf8")) as RunReceipt)
    : null;
  const events = opts.skipExtras ? [] : readSessionEvents(opts.runDir, 0);
  const logs = opts.skipExtras ? [] : listSessionLogs(opts.runDir);

  let diffSnippet: string | null = null;
  if (!opts.skipExtras && state.worktreeCreated !== false && state.worktreePath && fs.existsSync(state.worktreePath)) {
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
    diffSnippet,
  };
}
