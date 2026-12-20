#!/usr/bin/env node
/**
 * Deterministic synthetic, read-only dataset generator for M1-07.
 *
 * The dataset is consumed by the cold-startup benchmark (`bench-startup.mjs`)
 * and by the read-only smoke harness (`tests/smoke/desktop-smoke.mjs`). It is
 * fully synthetic: fixed PRNG seed, fixed timestamps, no user data, no host
 * names, no absolute paths, and no credentials. The generator only writes into
 * the output directory it is given and refuses to write inside a git working
 * tree, so it can never touch real user data or tracked files.
 *
 * Usage:
 *   node scripts/generate-dataset.mjs --out <dir> [--seed n] [--log-lines n]
 *                                      [--trace-events n] [--sessions n]
 *                                      [--projects n] [--bots n]
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DATASET_SCHEMA = "desktop-dataset/v1";
export const DEFAULT_SEED = 20261220;
export const DEFAULT_LOG_LINES = 50000;
export const DEFAULT_TRACE_EVENTS = 2000;
export const DEFAULT_SESSIONS = 24;
export const DEFAULT_PROJECTS = 6;
export const DEFAULT_BOTS = 8;
export const MAX_COUNT = 5_000_000;

/** Fixed base timestamp so repeated runs are byte-identical. */
const BASE_TIME_MS = Date.UTC(2026, 0, 1, 0, 0, 0, 0);

const LOG_LEVELS = ["debug", "info", "warn", "error"];
const TRACE_EVENTS = [
  "run_started",
  "stage_entered",
  "tool_call",
  "run_event",
  "stage_completed",
];
const SESSION_STATUS = ["running", "succeeded", "failed", "queued"];
const RISK_LEVELS = ["low", "medium", "high", null];
const BOT_ROLES = ["implementer", "reviewer", "planner", "operator"];
const BOT_PROVIDERS = ["codex", "claude", "gemini"];
const TRANSPORT_MODES = ["aether-hub", "local-only"];

/** Deterministic 32-bit PRNG (mulberry32). */
export function createRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function assertPositiveInt(name, value) {
  if (!Number.isInteger(value) || value < 1 || value > MAX_COUNT) {
    throw new Error(`${name} must be an integer between 1 and ${MAX_COUNT}`);
  }
}

function assertSeed(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new Error("seed must be an integer between 0 and 4294967295");
  }
}

function isoTime(offsetMs) {
  return new Date(BASE_TIME_MS + offsetMs).toISOString();
}

function pad(value, width) {
  return String(value).padStart(width, "0");
}

function pick(random, list) {
  return list[Math.floor(random() * list.length)];
}

function hex(random, digits = 8) {
  let value = Math.floor(random() * 0xffffffff)
    .toString(16)
    .padStart(8, "0");
  while (value.length < digits) {
    value += value;
  }
  return value.slice(0, digits);
}

function buildLogLines(count, random) {
  const lines = [];
  for (let seq = 1; seq <= count; seq += 1) {
    const level = pick(random, LOG_LEVELS);
    const stream = seq % 2 === 0 ? "stdout" : "stderr";
    const text = `synthetic log line ${pad(seq, 6)} level=${level} detail=${hex(random)}`;
    lines.push(
      JSON.stringify({ seq, stream, text, at: isoTime(seq * 250) }),
    );
  }
  return `${lines.join("\n")}\n`;
}

function buildTraceEvents(count, random) {
  const gapSeq = count > 1000 ? 1001 : null;
  const lines = [];
  for (let seq = 1; seq <= count; seq += 1) {
    if (seq === gapSeq) {
      lines.push(
        JSON.stringify({
          seq,
          event: "stream_gap",
          data: {
            kind: "stream_gap",
            fromSeq: seq - 100,
            toSeq: seq - 1,
            lastContinuousSeq: seq - 101,
            observedSeq: seq,
            resumeAfterSeq: seq - 101,
            reason: "synthetic gap for read-only smoke coverage",
          },
        }),
      );
      continue;
    }
    lines.push(
      JSON.stringify({
        seq,
        event: pick(random, TRACE_EVENTS),
        data: { seq, detail: `synthetic event ${pad(seq, 6)}`, nonce: hex(random, 12) },
      }),
    );
  }
  return `${lines.join("\n")}\n`;
}

function buildSessions(count, random) {
  const sessions = [];
  for (let index = 1; index <= count; index += 1) {
    const exitCode = index % 4 === 0 ? 0 : index % 4 === 1 ? null : index % 4 === 2 ? 1 : null;
    sessions.push({
      id: `sess-${pad(index, 4)}`,
      projectId: `proj-${pad(((index - 1) % DEFAULT_PROJECTS) + 1, 3)}`,
      runId: `run-${pad(index, 4)}`,
      title: index % 3 === 0 ? null : `Synthetic session ${pad(index, 4)}`,
      status: pick(random, SESSION_STATUS),
      result: index % 5 === 0 ? null : `synthetic-result-${pad(index, 4)}`,
      progressStage: `${(index % 6) + 1}/6`,
      exitCode,
      startedAt: isoTime(index * 60_000),
      finishedAt: index % 2 === 0 ? isoTime(index * 60_000 + 45_000) : null,
      owner: index % 3 === 0 ? null : pick(random, ["codex", "claude", "gemini"]),
      model: index % 4 === 0 ? null : `model-${pick(random, ["a", "b", "c"])}`,
      attempt: index % 7 === 0 ? null : (index % 3) + 1,
      summary: index % 6 === 0 ? null : `synthetic summary ${pad(index, 4)}`,
    });
  }
  return sessions;
}

function buildProjects(count, random) {
  const projects = [];
  for (let index = 1; index <= count; index += 1) {
    projects.push({
      id: `proj-${pad(index, 3)}`,
      factoryId: `factory-${pad(((index - 1) % 2) + 1, 3)}`,
      riskLevel: pick(random, RISK_LEVELS),
      baseSha: index % 3 === 0 ? null : `sha-${hex(random, 12)}`,
      checks: index % 2 === 0 ? ["lint", "test"] : [],
    });
  }
  return projects;
}

function buildPipelines(count, random) {
  const pipelines = [];
  for (let index = 1; index <= count; index += 1) {
    pipelines.push({
      id: `pipe-${pad(index, 3)}`,
      name: `Synthetic pipeline ${pad(index, 3)}`,
      stage: pick(random, ["build", "test", "review", "release"]),
      status: pick(random, ["queued", "running", "succeeded", null]),
      updatedAt: index % 3 === 0 ? null : isoTime(index * 30_000),
    });
  }
  return pipelines;
}

function buildPaBrief(random) {
  const goals = [];
  const decisions = [];
  const tasks = [];
  for (let index = 1; index <= 6; index += 1) {
    const goalId = `goal-${pad(index, 3)}`;
    goals.push({
      id: goalId,
      title: `Synthetic goal ${pad(index, 3)}`,
      acceptance: `synthetic acceptance ${pad(index, 3)}`,
      priority: index % 3 === 0 ? null : index % 4,
      status: index % 2 === 0 ? "active" : null,
    });
    decisions.push({
      id: `dec-${pad(index, 3)}`,
      goalId,
      sourceRef: `src-${pad(index, 3)}`,
      summary: `synthetic decision ${pad(index, 3)}`,
    });
    tasks.push({
      id: `task-${pad(index, 3)}`,
      goalId,
      title: `Synthetic task ${pad(index, 3)}`,
      owner: index % 2 === 0 ? "codex" : null,
      dependsOn: index > 1 ? [`task-${pad(index - 1, 3)}`] : [],
      version: index === 1 ? 0 : index,
      status: pick(random, ["queued", "in_progress", "blocked", "done"]),
      delegation: null,
      evidence: [],
      exception: null,
      observedAt: index % 2 === 0 ? isoTime(index * 15_000) : null,
      waitingFor: [],
      lease:
        index % 2 === 0
          ? { state: "known", epoch: index, holder: "codex", expiresAt: 1_800_000_000 + index, truncated: false }
          : { state: "unknown", epoch: null, holder: null, expiresAt: null, truncated: index % 4 === 1 },
    });
  }
  return { sequence: 42, goals, decisions, tasks };
}

function buildPaProjects(projects) {
  return {
    projects: projects.map((project) => ({
      id: project.id,
      factoryId: project.factoryId,
      riskLevel: project.riskLevel,
      baseSha: project.baseSha,
      checks: project.checks,
    })),
  };
}

function buildBots(count, random) {
  const bots = [];
  for (let index = 1; index <= count; index += 1) {
    bots.push({
      id: `bot-${pad(index, 3)}`,
      role: pick(random, BOT_ROLES),
      provider: pick(random, BOT_PROVIDERS),
      transportMode: pick(random, TRANSPORT_MODES),
      status: pick(random, ["idle", "running", "offline", null]),
      model: index % 3 === 0 ? null : `model-${pick(random, ["a", "b"])}`,
    });
  }
  return bots;
}

/**
 * Build every deterministic file as `{ path, content }`. The same options
 * always produce byte-identical content.
 */
export function buildFiles(options = {}) {
  const seed = options.seed ?? DEFAULT_SEED;
  const logLines = options.logLines ?? DEFAULT_LOG_LINES;
  const traceEvents = options.traceEvents ?? DEFAULT_TRACE_EVENTS;
  const sessions = options.sessions ?? DEFAULT_SESSIONS;
  const projects = options.projects ?? DEFAULT_PROJECTS;
  const bots = options.bots ?? DEFAULT_BOTS;
  assertSeed(seed);
  assertPositiveInt("logLines", logLines);
  assertPositiveInt("traceEvents", traceEvents);
  assertPositiveInt("sessions", sessions);
  assertPositiveInt("projects", projects);
  assertPositiveInt("bots", bots);

  const random = createRandom(seed);
  const projectList = buildProjects(projects, random);
  const files = [
    {
      path: "logs/session-0001.log.jsonl",
      content: buildLogLines(logLines, random),
    },
    {
      path: "traces/trace-0001.jsonl",
      content: buildTraceEvents(traceEvents, random),
    },
    {
      path: "sessions.json",
      content: `${JSON.stringify(buildSessions(sessions, random), null, 2)}\n`,
    },
    {
      path: "projects.json",
      content: `${JSON.stringify(projectList, null, 2)}\n`,
    },
    {
      path: "pipelines.json",
      content: `${JSON.stringify(buildPipelines(projects * 2, random), null, 2)}\n`,
    },
    {
      path: "pa/brief.json",
      content: `${JSON.stringify(buildPaBrief(random), null, 2)}\n`,
    },
    {
      path: "pa/projects.json",
      content: `${JSON.stringify(buildPaProjects(projectList), null, 2)}\n`,
    },
    {
      path: "bots.json",
      content: `${JSON.stringify(buildBots(bots, random), null, 2)}\n`,
    },
    {
      path: "desktop-home/README.txt",
      content:
        "Synthetic read-only desktop home for M1-07 bench and smoke.\nContains no user data and no real paths.\n",
    },
    {
      path: "pa-home/README.txt",
      content:
        "Synthetic read-only PA home for M1-07 bench and smoke.\nContains no user data and no real paths.\n",
    },
  ];
  return { seed, counts: { logLines, traceEvents, sessions, projects, bots }, files };
}

function sha256(content) {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function assertNotInsideGitWorktree(outDir) {
  let current = outDir;
  for (;;) {
    if (existsSync(path.join(current, ".git"))) {
      throw new Error(
        "refusing to write a synthetic dataset inside a git working tree",
      );
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return;
    }
    current = parent;
  }
}

/**
 * Write the deterministic dataset into `outDir` and return its manifest.
 * Only files inside `outDir` are created or overwritten.
 */
export function generateDataset(options = {}) {
  const outDir = options.outDir;
  if (typeof outDir !== "string" || outDir.trim() === "") {
    throw new Error("outDir is required");
  }
  const resolved = path.resolve(outDir);
  assertNotInsideGitWorktree(resolved);
  const { seed, counts, files } = buildFiles(options);
  mkdirSync(resolved, { recursive: true });
  const manifestFiles = [];
  for (const file of files) {
    const target = path.join(resolved, file.path);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, file.content, "utf8");
    manifestFiles.push({
      path: file.path,
      bytes: Buffer.byteLength(file.content, "utf8"),
      sha256: sha256(file.content),
    });
  }
  manifestFiles.sort((left, right) => (left.path < right.path ? -1 : 1));
  const manifest = {
    schema: DATASET_SCHEMA,
    seed,
    counts,
    generatedBy: "apps/desktop/scripts/generate-dataset.mjs",
    files: manifestFiles,
  };
  const manifestContent = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync(path.join(resolved, "manifest.json"), manifestContent, "utf8");
  return { outDir: resolved, manifest, manifestSha256: sha256(manifestContent) };
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = argv[index + 1];
    switch (arg) {
      case "--out":
        options.outDir = value;
        index += 1;
        break;
      case "--seed":
        options.seed = Number.parseInt(value ?? "", 10);
        index += 1;
        break;
      case "--log-lines":
        options.logLines = Number.parseInt(value ?? "", 10);
        index += 1;
        break;
      case "--trace-events":
        options.traceEvents = Number.parseInt(value ?? "", 10);
        index += 1;
        break;
      case "--sessions":
        options.sessions = Number.parseInt(value ?? "", 10);
        index += 1;
        break;
      case "--projects":
        options.projects = Number.parseInt(value ?? "", 10);
        index += 1;
        break;
      case "--bots":
        options.bots = Number.parseInt(value ?? "", 10);
        index += 1;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function main(argv) {
  const options = parseArgs(argv);
  const { outDir, manifest, manifestSha256 } = generateDataset(options);
  process.stdout.write(
    `${JSON.stringify(
      {
        schema: manifest.schema,
        seed: manifest.seed,
        counts: manifest.counts,
        files: manifest.files.length,
        manifestSha256,
        outDir,
      },
      null,
      2,
    )}\n`,
  );
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `generate-dataset failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
