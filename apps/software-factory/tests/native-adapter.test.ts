import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { AetherA2aAdapter } from "../src/adapters/aether-a2a-adapter.js";
import { claudeSessionHarness } from "../src/adapters/claude-session.js";
import { LocalCliAdapter } from "../src/adapters/local-cli-adapter.js";
import { adapterFailure } from "../src/adapters/trace.js";
import type { AgentAdapter, BuildRequest } from "../src/adapters/types.js";

function fixture(t: TestContext): BuildRequest {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-goal-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runId = path.basename(dir);
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ runId, factoryId: "factory" }));
  const specView = {
    id: "order", title: "Improve greeting", riskLevel: "green" as const,
    intent: { goal: "Welcome visitors", requirements: ["Use plain text"], nonGoals: ["No HTML"] },
    scope: { allowedPaths: ["*.txt"], forbiddenPaths: ["blocked.txt"] },
    deterministicCheckNames: ["public-check"],
    // Extra fields on a structurally compatible object must never be serialized.
    gates: { holdout: [{ name: "secret-check", command: "secret-script" }] },
  };
  return {
    runtime: { runId, runDir: dir, worktreePath: dir, logsDir: dir, silentExecMode: "pythonw" },
    role: {
      roleName: "owner",
      capabilities: {
        toolsAllow: [], toolsDeny: ["publish"], mcpAllow: [], mcpDeny: [],
        readDirs: [], writeDirs: [], denyDirs: ["private"], skills: [],
      },
    },
    providerId: "agent", specView, round: 2, repairFeedback: "Greeting is blank",
    contextSnippets: [{ path: "guide.txt", content: "Use short lines" }],
    plan: {
      summary: "placeholder-plan", steps: ["placeholder-step"], plannedFiles: [], risks: [],
      providerId: "placeholder-provider", createdAt: new Date().toISOString(),
    },
  };
}

function oneShot(adapter: AgentAdapter) {
  assert.ok(adapter.harness);
  assert.deepEqual(adapter.harness.capabilities(), {
    submitGoal: true, resume: false, feedback: false, cancel: false, events: false,
  });
  return adapter.harness;
}

function checkGoal(prompt: string) {
  for (const phrase of [
    "Welcome visitors", "Use plain text", "No HTML", "*.txt", "blocked.txt",
    "Greeting is blank", "Use short lines", "Role: owner", "Forbidden Tools: publish",
  ]) assert.ok(prompt.includes(phrase), phrase);
  assert.match(prompt, /plan.*test/i);
  assert.match(prompt, /do not commit.*push/i);
  assert.doesNotMatch(prompt, /placeholder-|secret-|Plan Steps|Plan Summary|the BUILDER/);
}

test("local CLI receives a single whole goal without a factory plan or hidden checks", async t => {
  const req = fixture(t);
  const harness = oneShot(new LocalCliAdapter("agent", {
    kind: "local-cli", preset: "custom", command: process.execPath, timeoutSec: 10,
    args: ["-e", [
      'const fs = require("node:fs")',
      'fs.writeFileSync("prompt.txt", fs.readFileSync(0), { flag: "wx" })',
      'process.stdout.write("goal complete")',
    ].join(";")],
  }));
  const outcome = await harness.submitGoal(req);
  assert.equal(outcome.summary, "goal complete");
  assert.deepEqual(outcome.operationsApplied, ["local-cli:custom"]);
  const prompt = fs.readFileSync(path.join(req.runtime.worktreePath, "prompt.txt"), "utf8");
  checkGoal(prompt);
  assert.match(prompt, /Edit files directly/);
});

function remote(req: BuildRequest, remoteMode: "patch" | "native") {
  const descriptorPath = path.join(req.runtime.runDir, "hub.json");
  fs.writeFileSync(descriptorPath, JSON.stringify({ base_url: "https://hub.invalid", auth_token: "fixture" }));
  return oneShot(new AetherA2aAdapter("agent", {
    kind: "aether-a2a", agentId: "worker", remoteMode,
  }, { descriptorPath }));
}

function completed(text: string) {
  return Response.json({ result: {
    id: "task", status: { state: "completed", message: { parts: [{ kind: "text", text }] } },
  } });
}

test("A2A goal preserves role metadata and checks patch paths before writing", async t => {
  const req = fixture(t);
  const harness = remote(req, "patch");
  let file = "welcome.txt";
  const calls = t.mock.method(globalThis, "fetch", async (_: unknown, init: RequestInit) => {
    const body = String(init.body);
    const { parts, metadata } = JSON.parse(body).params.message;
    assert.doesNotMatch(body, /placeholder-|secret-/);
    checkGoal(parts[0].text);
    assert.match(parts[0].text, /"operations"/);
    assert.match(parts[0].text, /do not edit files directly/i);
    assert.doesNotMatch(parts[0].text, /Edit files directly/);
    assert.deepEqual(metadata.capabilities, req.role?.capabilities);
    assert.equal(metadata.roleName, "owner");
    assert.equal(metadata.remoteMode, "patch");
    assert.equal(metadata.round, 2);
    return completed(JSON.stringify({
      summary: "patch ready", operations: [{ action: "write", path: file, content: "Hello" }],
    }));
  });
  const outcome = await harness.submitGoal(req);
  assert.equal(outcome.summary, "patch ready");
  assert.equal(fs.readFileSync(path.join(req.runtime.worktreePath, file), "utf8"), "Hello");
  file = "blocked.txt";
  await assert.rejects(harness.submitGoal(req), e => adapterFailure(e)?.reason === "patch_unconfirmed");
  assert.equal(fs.existsSync(path.join(req.runtime.worktreePath, file)), false);
  assert.equal(calls.mock.callCount(), 2);
});

test("A2A direct goals require completion and never retry an uncertain dispatch", async t => {
  const req = fixture(t);
  const harness = remote(req, "native");
  let done = true;
  const calls = t.mock.method(globalThis, "fetch", async (_: unknown, init: RequestInit) => {
    const { parts, metadata } = JSON.parse(String(init.body)).params.message;
    checkGoal(parts[0].text);
    assert.match(parts[0].text, /Edit files directly/);
    assert.equal(metadata.remoteMode, "native");
    return done ? completed("direct result") : new Response(null, { status: 503 });
  });
  assert.equal((await harness.submitGoal(req)).summary, "direct result");
  done = false;
  await assert.rejects(harness.submitGoal(req), e => adapterFailure(e)?.retrySafe === false);
  assert.equal(calls.mock.callCount(), 2);
});

test("live feedback refuses another run, duplicate turns, and attempts after an ambiguous exit", async t => {
  const req = fixture(t);
  const rounds: number[] = [];
  const harness = claudeSessionHarness(async request => {
    rounds.push(request.round);
    if (request.round === 2) throw new Error("lost response");
    return { providerId: req.providerId, durationMs: 1, summary: "ready", operationsApplied: [] };
  });
  await harness.submitGoal({ ...req, round: 1, repairFeedback: undefined });
  await assert.rejects(harness.feedback!({ ...req, runtime: { ...req.runtime, runId: "other" } }), /matching/);
  await assert.rejects(harness.feedback!({ ...req, providerId: "other" }), /matching/);
  const pending = harness.feedback!(req);
  await assert.rejects(harness.feedback!(req), /matching/);
  await assert.rejects(pending, /lost response/);
  await assert.rejects(harness.feedback!(req), /matching/);
  await assert.rejects(harness.feedback!({ ...req, round: 0 }), /matching/);
  assert.deepEqual(rounds, [1, 2]);
});
