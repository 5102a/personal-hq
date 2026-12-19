import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FactoryConfig, ResolvedRoleTarget, RunState } from "../types.js";
import { digest } from "../state/actions.js";
import { readCompletedPatch } from "../aether/task-recovery.js";
import { projectTrace } from "../trace/project.js";
import { readTrace } from "../trace/store.js";
import { candidateFiles } from "../delivery/candidate.js";
import { publishOnce, sha256 } from "../verifier/evidence.js";
import { getChangedFiles } from "../workspace/git-worktree.js";

interface Turn {
  phase: "verify" | "repair";
  span: string;
  bindingDigest: string;
  target: ResolvedRoleTarget;
}

interface RemoteTurn {
  phase: "patch";
  providerId: string;
  span: string;
  tool: string;
  response: string;
}

export interface NativeScope {
  homeDir: string;
  runDir: string;
  state: RunState;
  config: FactoryConfig;
}

function invalid(): never {
  throw new Error("Native checkpoint cannot prove the original session, inputs or workspace. Reconcile before retrying.");
}

function transcriptProjects(root: string, worktreePath: string, canonicalCwd: string): string[] {
  const names = new Set<string>();
  const candidates = new Set<string>();
  for (const candidate of [worktreePath, path.resolve(worktreePath), canonicalCwd]) {
    candidates.add(candidate);
    if (candidate !== canonicalCwd) candidates.add(path.resolve(candidate));
  }
  for (const candidate of candidates) {
    names.add(candidate.replace(/[^a-zA-Z0-9]/g, "-"));
  }
  return [...names].map(name => path.join(root, "projects", name));
}

function transcript({ state, config }: NativeScope) {
  const attempt = state.nativeAttempt;
  if (attempt?.state !== "completed" || !attempt.sessionDigest || !state.worktreeCreated ||
      state.execution?.effective !== "native" || state.revision || state.commitSha || state.previewPending) invalid();
  const provider = config.providers[attempt.providerId];
  if (provider?.kind !== "local-cli" || provider.preset !== "claude" || !provider.claudeNativeSession) invalid();
  const root = provider.env?.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  if (!path.isAbsolute(root)) invalid();
  const cwd = fs.realpathSync.native(state.worktreePath);
  const matches: Array<{ project: string; name: string }> = [];
  for (const project of transcriptProjects(root, state.worktreePath, cwd)) {
    let stat;
    try {
      stat = fs.lstatSync(project);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      invalid();
    }
    if (!stat.isDirectory()) invalid();
    for (const name of fs.readdirSync(project)) {
      if (/^[a-f0-9-]{36}\.jsonl$/.test(name) && sha256(name.slice(0, -6)) === attempt.sessionDigest) {
        matches.push({ project, name });
      }
    }
  }
  // Claude may key the project directory by the path the CLI was given
  // (including Windows 8.3 short paths) or by its canonical real path.
  // Accept one matching transcript only; duplicate candidates are ambiguous.
  if (matches.length !== 1) invalid();
  const { project, name } = matches[0]!;
  const file = path.join(project, name);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024 * 1024) invalid();
  const bytes = fs.readFileSync(file);
  const id = name.slice(0, -6);
  // A transcript alone is not a receipt. Require the verified CLI result above
  // as well as an unchanged, terminal conversation in the exact working tree.
  const messages = bytes.toString("utf8").trim().split("\n").map(line => JSON.parse(line));
  const last = messages.findLast(m => m.type === "assistant" || m.type === "user");
  if (last?.sessionId !== id || last.type !== "assistant" || last.message?.role !== "assistant" ||
      fs.realpathSync.native(last.cwd) !== cwd || last.message?.stop_reason === "tool_use" ||
      !Array.isArray(last.message.content) || last.message.content.some((p: {type: string}) => p.type === "tool_use")) invalid();
  return { id, proof: digest([fs.realpathSync.native(file), stat.dev, stat.ino, sha256(bytes)]) };
}

function frozen({state, runDir}: NativeScope) {
  const { status, wait, updatedAt, waitingMs, nativeCheckpoint, ...rest } = state;
  return digest([fs.realpathSync.native(runDir), rest]);
}

async function workspace({state, config}: NativeScope) {
  const dir = state.worktreePath;
  const stat = fs.lstatSync(dir);
  const files = await getChangedFiles(dir, config.runtime);
  return digest([stat.dev, stat.ino, fs.realpathSync.native(dir), sha256(fs.readFileSync(path.join(dir, ".git"))),
    candidateFiles(dir, files, state.baseSha!)]);
}

function ticket({homeDir, state}: NativeScope, key: string) {
  if (!/^[0-9a-f]{64}$/.test(key)) invalid();
  const dir = path.join(fs.realpathSync.native(homeDir), "native-turns");
  const rel = path.relative(fs.realpathSync.native(state.worktreePath), dir);
  if (!path.isAbsolute(rel) && !rel.startsWith(".." + path.sep)) invalid();
  if (fs.existsSync(dir) && !fs.lstatSync(dir).isDirectory()) invalid();
  return path.join(dir, key);
}

// A single known Hub task may finish after the client dies. A readback
// never authorizes a new dispatch or replay of a remote native action.
async function patchText({ state, config }: NativeScope) {
  const a = state.nativeAttempt;
  if (!a?.taskRef || a.state !== "submitted" || a.round !== 1 || state.repairRound ||
      state.execution?.effective !== "native" || state.currentStage !== "build" ||
      !state.worktreeCreated || state.commitSha || state.revision || state.previewPending) invalid();
  const provider = config.providers[a.providerId];
  if (provider?.kind !== "aether-a2a" || provider.remoteMode === "native") invalid();
  const text = await readCompletedPatch({ runId: state.runId, taskId: a.taskRef, hub: config.aetherHub,
    agentId: provider.agentId, peer: provider.peer });
  if (!text) invalid();
  return text;
}

export async function completedRemoteTurn(scope: NativeScope): Promise<RemoteTurn | undefined> {
  try {
    const { state, runDir, config } = scope;
    const a = state.nativeAttempt;
    if (!a?.taskRef || a.state !== "submitted" || state.nativeCheckpoint) return;
    const journal = readTrace(runDir);
    const trace = projectTrace(journal.events);
    const open = trace.spans.filter(s => ["agent", "tool"].includes(s.kind) && !s.endSeq);
    const agent = open.find(s => s.kind === "agent");
    const tool = open.find(s => s.kind === "tool");
    if (!journal.coverage.complete || trace.issues.length || open.length !== 2 || !agent || !tool ||
        agent.nodeId !== "build" || agent.providerId !== a.providerId || tool.providerId !== a.providerId ||
        !tool.tool?.startsWith("aether.message.") || tool.parentSpanId !== agent.spanId || tool.taskId !== a.taskRef ||
        state.nodes?.some(n => n.status === "running" && n.nodeId !== "build") ||
        !state.nodes?.some(n => n.status === "running" && n.nodeId === "build" && n.assignedProvider === a.providerId) ||
        trace.spans.some(s => s.kind === "tool" && (s.tool === "workspace.patch" || s.taskId && s.spanId !== tool.spanId)) ||
        (await getChangedFiles(state.worktreePath, config.runtime)).length) return;
    const text = await patchText(scope);
    return { phase: "patch", providerId: a.providerId, span: agent.spanId, tool: tool.spanId, response: sha256(text) };
  } catch { return; }
}

export async function sealTurn(scope: NativeScope, turn: Turn | RemoteTurn) {
  const { state, runDir } = scope;
  const journal = readTrace(runDir);
  if (!journal.coverage.complete || (turn.phase !== "patch" && !journal.events.some(e => e.spanId === turn.span && e.type === "agent.passed"))) invalid();
  const record = {
    turn, frozen: frozen(scope), workspace: await workspace(scope), transcript: turn.phase === "patch" ? undefined : transcript(scope).proof,
    trace: digest(journal.events), count: journal.events.length,
  };
  const key = digest(record);
  publishOnce(ticket(scope, key), JSON.stringify(record));
  state.nativeCheckpoint = key;
}

export async function inspectTurn(scope: NativeScope) {
  const { state, runDir } = scope;
  const key = state.nativeCheckpoint;
  if (!key) invalid();
  try {
    const file = ticket(scope, key);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || fs.existsSync(file + ".used")) invalid();
    const record = JSON.parse(fs.readFileSync(file, "utf8"));
    const turn = record.turn as Turn | RemoteTurn;
    const journal = readTrace(runDir);
    const tail = journal.events.slice(record.count);
    if (state.status === "waiting_inputs") {
      const receipt = JSON.parse(fs.readFileSync(path.join(runDir, "receipt.json"), "utf8"));
      if (tail.length !== 3 || tail[0]?.type !== "wait.started" || tail[0].source !== "recovery" ||
          tail[1]?.type !== "receipt.written" || tail[1].outputDigest !== digest(receipt) ||
          tail[2]?.type !== "run.waiting" || !tail[2].evidenceRefs?.includes("receipt:" + digest(receipt))) invalid();
    } else if (state.status !== "running" || tail.length) invalid();
    if (digest(record) !== key || record.frozen !== frozen(scope) || record.workspace !== await workspace(scope) ||
        !journal.coverage.complete || record.trace !== digest(journal.events.slice(0, record.count))) invalid();
    if (turn.phase === "patch") {
      const text = await patchText(scope);
      if (turn.response !== sha256(text) || turn.providerId !== state.nativeAttempt?.providerId) invalid();
      const recheck = async () => {
        if (record.workspace !== await workspace(scope) || turn.response !== sha256(await patchText(scope))) invalid();
      };
      return { ...turn, text, recheck };
    }
    const identity = transcript(scope);
    if (record.transcript !== identity.proof ||
        turn.target.provider !== state.nativeAttempt?.providerId ||
        state.repairRound !== state.nativeAttempt.round - (turn.phase === "verify" ? 1 : 0)) invalid();
    const recheck = async () => {
      if (record.workspace !== await workspace(scope) || transcript(scope).proof !== identity.proof) invalid();
    };
    return { ...turn, recheck, session: { id: identity.id, bindingDigest: turn.bindingDigest, nextRound: state.nativeAttempt.round + 1 } };
  } catch { return invalid(); }
}

export function consumeTurn(scope: NativeScope) {
  const key = scope.state.nativeCheckpoint;
  if (!key) invalid();
  publishOnce(ticket(scope, key) + ".used", "claimed");
  delete scope.state.nativeCheckpoint;
}
