import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { writeJsonAtomic } from "../src/engine/gate.js";
import { execSilent } from "../src/exec/silent-exec.js";
import {
  createFactoryKernel,
  loadCapabilityProfiles,
  OptimizationGateError,
  PolicyManager,
  type CapabilityProfilesSnapshot,
  type DataReadinessReport,
  type DecisionCalibrationReport,
  type DynamicRoutingResult,
  type ExperienceCandidate,
  type ManagedPolicyRecord,
  type PolicyEvaluationReport,
  type WorkflowOptimizationReport,
} from "../src/kernel/index.js";
import { handleMcpJsonRpc } from "../src/mcp/handler.js";
import { startFactoryServer } from "../src/server/index.js";
import { digest } from "../src/state/actions.js";
import { readScopeSnapshot, writeScopeMemory } from "../src/state/scoped-store.js";
import { recordTrace } from "../src/trace/store.js";
import type { DecisionExecutionResult, RunReceipt, RunState } from "../src/types.js";

function makeTempDir(t: TestContext, prefix = "sf-v09-trial-"): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function runGit(cwd: string, ...args: string[]): Promise<string> {
  const res = await execSilent({ command: "git", args, cwd, mode: "node-hidden" });
  assert.equal(res.exitCode, 0, `git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  return res.stdout.trim();
}

async function initTempGitRepo(repoDir: string): Promise<string> {
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "tests"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ name: "v09-trial-app", type: "module" }), "utf8");
  fs.writeFileSync(path.join(repoDir, "src", "app.mjs"), "export function hello() { return 'hi'; }\n", "utf8");
  fs.writeFileSync(
    path.join(repoDir, "tests", "app.test.mjs"),
    "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { hello } from '../src/app.mjs';\ntest('hello', () => { assert.equal(hello(), 'hello'); });\n",
    "utf8"
  );
  await runGit(repoDir, "init", "-b", "main");
  await runGit(repoDir, "config", "user.email", "v09-trial@local");
  await runGit(repoDir, "config", "user.name", "v09 Trial");
  await runGit(repoDir, "add", "-A");
  await runGit(repoDir, "commit", "-m", "init");
  return runGit(repoDir, "rev-parse", "HEAD");
}

function writeDualProviderFactory(params: {
  root: string;
  repoDir: string;
}): { configPath: string; specPath: string } {
  const fDir = path.join(params.root, "custom-factory");
  const specsDir = path.join(fDir, "specs");
  fs.mkdirSync(specsDir, { recursive: true });

  const scenarioPath = path.join(fDir, "mock-scenario.json");
  fs.writeFileSync(
    scenarioPath,
    JSON.stringify({
      plan: {
        summary: "Update hello implementation",
        steps: ["Edit src/app.mjs"],
        plannedFiles: ["src/app.mjs"],
        risks: [],
      },
      builds: {
        default: {
          summary: "Updated hello()",
          operations: [
            {
              action: "write",
              path: "src/app.mjs",
              content: "export function hello() { return 'hello'; }\n",
            },
          ],
        },
      },
      review: { approved: true, summary: "LGTM", blockers: [], suggestions: [] },
    }),
    "utf8"
  );

  const configPath = path.join(fDir, "factory.yaml");
  fs.writeFileSync(
    configPath,
    `apiVersion: software-factory/v1
kind: FactoryConfig
metadata:
  name: v09-trial-factory
  description: Closed-loop optimization trial factory
runtime:
  runsDir: ./runs
  commitMode: commit
  silentExecMode: node-hidden
providers:
  slow-agent:
    kind: mock
    model: slow-v1
    scenarioPath: ${scenarioPath.replace(/\\/g, "/")}
  fast-agent:
    kind: mock
    model: fast-v2
    scenarioPath: ${scenarioPath.replace(/\\/g, "/")}
roles:
  planner:
    primary: fast-agent
  builder:
    primary: slow-agent
    fallback:
      - fast-agent
  reviewer:
    primary: fast-agent
defaults:
  maxRepairRounds: 1
  escalateAfterSameCause: 2
  stepTimeoutSec: 30
  maxTotalMinutes: 5
  cleanupWorktreeOnPass: false
`,
    "utf8"
  );

  const specPath = path.join(specsDir, "hello-task.yaml");
  fs.writeFileSync(
    specPath,
    `apiVersion: software-factory/v1
kind: WorkOrder
metadata:
  id: hello-task
  title: Implement hello()
  riskLevel: green
target:
  repo: ${params.repoDir.replace(/\\/g, "/")}
  baseBranch: main
intent:
  goal: Make hello() return hello
  requirements:
    - hello() returns hello
scope:
  allowedPaths:
    - "src/**"
gates:
  deterministic:
    - name: unit-tests
      command: "node --test"
      timeoutSec: 30
  review:
    enabled: true
    requireApprove: true
`,
    "utf8"
  );

  return { configPath, specPath };
}

function seedTraceRun(params: {
  runsDir: string;
  configPath: string;
  factoryId: string;
  projectId: string;
  repoDir: string;
  baseSha: string;
  runId: string;
  specId: string;
  pipelineId?: string;
  startedAt: string;
  status: "passed" | "failed";
  role?: string;
  providerId: string;
  model?: string;
  durationMs: number;
  waitingMs?: number;
  costUsd?: number | null;
  attempts?: number;
  failureReason?: string;
  decisions?: DecisionExecutionResult[];
  humanOutcome?: "confirmed" | "rejected";
}): string {
  const runDir = path.join(params.runsDir, params.runId);
  fs.mkdirSync(runDir, { recursive: true });
  const role = params.role ?? "builder";
  const pipelineId = params.pipelineId;
  const attempts = params.attempts ?? 1;
  const runStatus = params.status === "passed" ? "passed" : "failed_error";
  const confirmations =
    params.humanOutcome && params.decisions?.[0]?.gateId
      ? {
          [params.decisions[0].gateId]: {
            status: params.humanOutcome,
            source: "human" as const,
          },
        }
      : undefined;

  const state: RunState = {
    apiVersion: "software-factory/v1",
    kind: "RunState",
    runId: params.runId,
    factoryId: params.factoryId,
    projectId: params.projectId,
    pipelineId,
    requirementId: "req-v09",
    specId: params.specId,
    specPath: path.join(path.dirname(params.configPath), "specs", `${params.specId}.yaml`),
    configPath: params.configPath,
    status: runStatus,
    currentStage: "gate",
    approved: params.humanOutcome !== "rejected",
    startedAt: params.startedAt,
    updatedAt: params.startedAt,
    targetRepo: params.repoDir,
    baseBranch: "main",
    baseSha: params.baseSha,
    worktreeBranch: `factory/${params.runId}`,
    worktreePath: runDir,
    plan: null,
    repairRound: Math.max(0, attempts - 1),
    consecutiveSameCauseFailures: 0,
    lastFailureFingerprint: null,
    builderRouteIndex: 0,
    providersUsed: [params.providerId],
    lastChecks: [],
    lastReview: null,
    commitSha: null,
    warnings: [],
    error: params.status === "failed" ? params.failureReason ?? "check_failed" : null,
    decisions: params.decisions,
    confirmations,
    operatorActions: params.humanOutcome === "rejected" ? ["reject"] : params.humanOutcome === "confirmed" ? ["approve"] : [],
  };
  writeJsonAtomic(path.join(runDir, "state.json"), state);

  const receipt: RunReceipt = {
    apiVersion: "software-factory/v1",
    kind: "RunReceipt",
    runId: params.runId,
    factoryId: params.factoryId,
    projectId: params.projectId,
    pipelineId,
    requirementId: "req-v09",
    specId: params.specId,
    status: runStatus,
    riskLevel: "green",
    startedAt: params.startedAt,
    finishedAt: params.startedAt,
    durationMs: params.durationMs,
    workspace: {
      targetRepo: params.repoDir,
      baseBranch: "main",
      worktreeBranch: `factory/${params.runId}`,
      worktreePath: runDir,
      commitSha: null,
      changedFiles: [],
      scopeViolations: [],
    },
    checks: [],
    review: null,
    repairRounds: Math.max(0, attempts - 1),
    providersUsed: [params.providerId],
    warnings: [],
    nextAction: params.status === "passed" ? "Done" : "Inspect failure",
    confirmations,
    operatorActions: state.operatorActions,
  };
  writeJsonAtomic(path.join(runDir, "receipt.json"), receipt);

  recordTrace(runDir, {
    kind: "run",
    type: "run.created",
    spanId: "run",
    status: "running",
    occurredAt: params.startedAt,
  });
  recordTrace(runDir, {
    kind: "stage",
    spanId: "stage:build",
    parentSpanId: "run",
    stage: "build",
    nodeId: "build",
    type: "stage.started",
    status: "running",
    occurredAt: params.startedAt,
  });

  for (let a = 1; a <= attempts; a++) {
    const isLast = a === attempts;
    const spanStatus = isLast ? params.status : "failed";
    recordTrace(runDir, {
      kind: "agent",
      spanId: `agent:${role}:${a}`,
      parentSpanId: "stage:build",
      stage: a > 1 ? "repair" : "build",
      nodeId: "build",
      role,
      attempt: a,
      providerId: params.providerId,
      model: params.model,
      type: spanStatus === "passed" ? "agent.passed" : "agent.failed",
      status: spanStatus,
      reason: spanStatus === "failed" ? params.failureReason ?? "check_failed" : undefined,
      durationMs: Math.round(params.durationMs / attempts),
      waitingMs: isLast ? params.waitingMs : undefined,
      costUsd: isLast && params.costUsd !== null && params.costUsd !== undefined ? params.costUsd : undefined,
      occurredAt: params.startedAt,
    });
  }

  recordTrace(runDir, {
    kind: "stage",
    spanId: "stage:build",
    parentSpanId: "run",
    stage: "build",
    nodeId: "build",
    type: params.status === "passed" ? "stage.passed" : "stage.failed",
    status: params.status,
    durationMs: params.durationMs,
    occurredAt: params.startedAt,
  });

  if (params.status === "failed" && params.failureReason === "scope_violation") {
    recordTrace(runDir, {
      kind: "check",
      spanId: "check:scope:build",
      parentSpanId: "run",
      stage: "verify",
      nodeId: "scope-check",
      role,
      type: "check.failed",
      status: "failed",
      reason: "scope_violation",
      durationMs: 120,
      occurredAt: params.startedAt,
    });
  }

  recordTrace(runDir, {
    kind: "run",
    type: `run.${params.status}`,
    spanId: "run",
    status: params.status,
    local: params.status,
    reason: params.status === "failed" ? params.failureReason ?? "check_failed" : undefined,
    durationMs: params.durationMs,
    waitingMs: params.waitingMs ?? 0,
    evidenceRefs: [`receipt:${digest(receipt)}`],
    occurredAt: params.startedAt,
  });

  return runDir;
}

function makeDecision(params: {
  gateId: string;
  confidence: number;
  needsReview: boolean;
  knownCostUsd: number | null;
}): DecisionExecutionResult {
  return {
    gateId: params.gateId,
    unitId: "triage-fast",
    strategy: "direct",
    downstream: "advisory",
    status: params.needsReview ? "review" : "decided",
    decision: true,
    combined: true,
    confidence: params.confidence,
    needsReview: params.needsReview,
    advice: params.needsReview ? "human_review" : "proceed",
    matchedAdrIds: [],
    results: [],
    callsUsed: 1,
    elapsedMs: 35,
    knownCostUsd: params.knownCostUsd,
    reason: params.needsReview ? "Below threshold" : "High confidence",
    createdAt: "2026-07-01T00:00:00.000Z",
  };
}

describe("v0.9 Hard Gate 3: Optimization Wiring, Cold-Start Guard, Closed-Loop Trial & UI/HTTP/CLI/MCP Parity", () => {
  it("1. enforces Cold-Start Data Readiness Gate across kernel, HTTP, router fallback, and orchestrator shadow mode", async (t) => {
    const tmp = makeTempDir(t, "sf-v09-cold-");
    const homeDir = path.join(tmp, "sf-home");
    const repoDir = path.join(tmp, "repo");
    const baseSha = await initTempGitRepo(repoDir);

    const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
    const { configPath, specPath } = writeDualProviderFactory({ root: tmp, repoDir });
    const factory = kernel.factories.register({
      id: "trial-fac",
      configPath,
      setDefault: true,
    });
    const project = kernel.projects.upsert(
      { id: "trial-proj", name: "Trial App", repo: repoDir, riskLevel: "green" },
      factory.id
    );

    // Seed 12 synthetic/mock-only runs + 3 real valid runs -> below threshold (10)
    for (let i = 0; i < 12; i++) {
      seedTraceRun({
        runsDir: factory.runsDir,
        configPath,
        factoryId: factory.id,
        projectId: project.id,
        repoDir,
        baseSha,
        runId: `synth-run-${i}`,
        specId: `synthetic-spec-${i}`,
        startedAt: new Date(Date.parse("2026-07-01T00:00:00.000Z") + i * 60_000).toISOString(),
        status: "passed",
        providerId: "mock",
        durationMs: 300,
      });
    }
    for (let i = 0; i < 3; i++) {
      seedTraceRun({
        runsDir: factory.runsDir,
        configPath,
        factoryId: factory.id,
        projectId: project.id,
        repoDir,
        baseSha,
        runId: `real-small-${i}`,
        specId: "real-task",
        startedAt: new Date(Date.parse("2026-07-01T01:00:00.000Z") + i * 60_000).toISOString(),
        status: "passed",
        providerId: "fast-agent",
        model: "fast-v2",
        durationMs: 400,
        costUsd: 0.02,
      });
    }

    const readiness = kernel.optimization.readiness({ factoryId: factory.id });
    assert.equal(readiness.ready, false);
    assert.equal(readiness.filteredSyntheticCount, 12);
    assert.equal(readiness.validRunsCount, 3);

    kernel.optimization.registerPolicy({
      id: "adaptive-v1",
      name: "Adaptive Router v1",
      minConfidence: 0.85,
    });

    // Cold-start guard MUST block active mode even with confirm: true
    assert.throws(
      () => kernel.optimization.setPolicyMode("adaptive-v1", "active", { confirm: true, factoryId: factory.id }),
      (err: unknown) => err instanceof OptimizationGateError && err.statusCode === 409
    );

    // Start HTTP server and verify 409 rejection on active switch & 401 auth guard
    const server = await startFactoryServer({
      kernel,
      homeDir,
      host: "127.0.0.1",
      port: 0,
      writeDescriptor: false,
      enableAutonomy: false,
    });
    t.after(async () => {
      await server.close();
    });

    const unauthMode = await fetch(`${server.url}/api/v1/optimization/policies/adaptive-v1/mode`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "active", confirm: true }),
    });
    assert.equal(unauthMode.status, 401);

    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      "Content-Type": "application/json",
    };

    const coldActiveResp = await fetch(`${server.url}/api/v1/optimization/policies/adaptive-v1/mode`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ mode: "active", confirm: true, factoryId: factory.id }),
    });
    assert.equal(coldActiveResp.status, 409);

    // Even if rankTargets is called with mode:"active" during cold start, router falls back to static chain
    const blockedRank = kernel.optimization.rankTargets({
      factoryId: factory.id,
      role: "builder",
      taskType: "feature-dev",
      mode: "active",
      targets: [
        { provider: "slow-agent", model: "slow-v1" },
        { provider: "fast-agent", model: "fast-v2" },
      ],
    });
    assert.equal(blockedRank.readinessBlocked, true);
    assert.equal(blockedRank.fallbackReason, "cold_start_blocked");
    assert.equal(blockedRank.changed, false);
    assert.deepEqual(
      blockedRank.effectiveTargets.map((x) => x.provider),
      ["slow-agent", "fast-agent"]
    );

    // Shadow mode IS permitted during cold start and orchestrator records routing.shadow without changing order
    const shadowResp = await fetch(`${server.url}/api/v1/optimization/policies/adaptive-v1/mode`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ mode: "shadow", factoryId: factory.id }),
    });
    assert.equal(shadowResp.status, 200);
    const shadowPolicy = (await shadowResp.json()) as ManagedPolicyRecord;
    assert.equal(shadowPolicy.mode, "shadow");

    // Build capability profiles so shadow recommendation wants fast-agent ahead of slow-agent
    kernel.optimization.profiles({ factoryId: factory.id });

    const sessionRes = await kernel.sessions.start({
      factoryId: factory.id,
      specPath,
      wait: true,
    });
    assert.equal(sessionRes.status, "passed");
    // Static primary builder is slow-agent -> must NOT be reordered in shadow mode!
    const detail = await kernel.sessions.get(sessionRes.sessionId, factory.id);
    const buildNode = detail.state.nodes?.find((n) => n.nodeId === "build");
    assert.equal(buildNode?.assignedProvider, "slow-agent");

    const traceDetail = kernel.traces.get(sessionRes.sessionId, { factoryId: factory.id });
    const shadowTraceEvents = traceDetail.events.filter((e) => e.type === "routing.shadow");
    assert.ok(shadowTraceEvents.length >= 1, "Expected routing.shadow trace event during shadow execution");
    const routingDiagPath = path.join(factory.runsDir, sessionRes.sessionId, "decisions", "routing-build.json");
    assert.ok(fs.existsSync(routingDiagPath), "Expected routing-build.json diagnostic metadata");
  });

  it("2. completes full closed loop: Profiles -> Offline Eval -> Shadow -> Active Routing (with Circuit Breaker) -> Rollback -> Experience/Calibrate/Advice + HTTP/CLI/MCP/Web", async (t) => {
    const tmp = makeTempDir(t, "sf-v09-loop-");
    const homeDir = path.join(tmp, "sf-home");
    const repoDir = path.join(tmp, "repo");
    const baseSha = await initTempGitRepo(repoDir);

    const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
    const { configPath, specPath } = writeDualProviderFactory({ root: tmp, repoDir });
    const factory = kernel.factories.register({
      id: "loop-fac",
      configPath,
      setDefault: true,
    });
    const project = kernel.projects.upsert(
      { id: "loop-proj", name: "Closed Loop App", repo: repoDir, riskLevel: "green" },
      factory.id
    );

    const scopeCtx = {
      homeDir,
      factoryRoot: factory.rootDir,
      factoryId: factory.id,
      projectId: project.id,
      projectRepo: repoDir,
    };
    const initialMemory = "# Loop Project Memory\n\n- Keep deterministic checks green.\n";
    writeScopeMemory("project", project.id, scopeCtx, initialMemory, false);
    const exactInitialMemory = fs.readFileSync(
      readScopeSnapshot("project", project.id, scopeCtx).memoryPath,
      "utf8"
    );

    // Populate 14 verified non-synthetic traces:
    // - 10 fast-agent runs (all passed, fast 400-500ms, known cost $0.02, high-confidence auto-approved decisions)
    // - 4 slow-agent runs (2 failed incl. 1 scope_violation + 2 slow 2200ms with 2 attempts, unreported costs on 2 runs)
    for (let i = 0; i < 10; i++) {
      seedTraceRun({
        runsDir: factory.runsDir,
        configPath,
        factoryId: factory.id,
        projectId: project.id,
        repoDir,
        baseSha,
        runId: `fast-pass-${i}`,
        specId: "hello-task",
        startedAt: new Date(Date.parse("2026-07-02T00:00:00.000Z") + i * 60_000).toISOString(),
        status: "passed",
        role: "builder",
        providerId: "fast-agent",
        model: "fast-v2",
        durationMs: 400 + (i % 3) * 50,
        costUsd: 0.02,
        attempts: 1,
        decisions: [
          makeDecision({
            gateId: "gate-triage",
            confidence: 0.92,
            needsReview: false,
            knownCostUsd: 0.001,
          }),
        ],
        humanOutcome: "confirmed",
      });
    }

    for (let i = 0; i < 4; i++) {
      const failed = i < 2;
      seedTraceRun({
        runsDir: factory.runsDir,
        configPath,
        factoryId: factory.id,
        projectId: project.id,
        repoDir,
        baseSha,
        runId: `slow-run-${i}`,
        specId: "hello-task",
        startedAt: new Date(Date.parse("2026-07-02T02:00:00.000Z") + i * 60_000).toISOString(),
        status: failed ? "failed" : "passed",
        role: "builder",
        providerId: "slow-agent",
        model: "slow-v1",
        durationMs: 2200 + i * 200,
        waitingMs: 600,
        // Deliberately omit cost on 2 runs to verify honest unreported accounting
        costUsd: i % 2 === 0 ? 0.08 : null,
        attempts: 2,
        failureReason: i === 0 ? "scope_violation" : "check_failed",
        decisions: [
          makeDecision({
            gateId: "gate-triage",
            confidence: 0.65,
            needsReview: false,
            knownCostUsd: null,
          }),
        ],
        humanOutcome: failed ? "rejected" : "confirmed",
      });
    }

    // 2a. Data Readiness passes now
    const readiness = kernel.optimization.readiness({ factoryId: factory.id });
    assert.equal(readiness.ready, true);
    assert.equal(readiness.validRunsCount, 14);
    assert.ok(readiness.eligibleBuckets.some((b) => b.bucket === "builder::default"));

    // 2b. Build + persist capability profiles (honest costs + P50/P95)
    const profilesSnap = kernel.optimization.profiles({ factoryId: factory.id });
    assert.ok(profilesSnap.profiles.length >= 2);
    const persistedSnap = loadCapabilityProfiles({ homeDir });
    assert.ok(persistedSnap);
    const fastProf = profilesSnap.profiles.find((p) => p.providerId === "fast-agent");
    const slowProf = profilesSnap.profiles.find((p) => p.providerId === "slow-agent");
    assert.ok(fastProf && slowProf);
    assert.equal(fastProf.sampleCount, 10);
    assert.equal(fastProf.successRate, 1);
    assert.equal(fastProf.avgKnownCostUsd, 0.02);
    assert.ok(fastProf.p50DurationMs <= fastProf.p95DurationMs);
    assert.equal(slowProf.sampleCount, 8);
    assert.equal(slowProf.unreportedCostCount, 6);
    assert.equal(slowProf.reportedCostCount, 2);
    assert.equal(slowProf.avgKnownCostUsd, 0.08);

    // 2c. Offline policy evaluation
    const evalReport = await kernel.optimization.evaluatePolicy({
      policyId: "opt-loop-v1",
      factoryId: factory.id,
      candidatePolicy: {
        id: "opt-loop-v1",
        name: "Loop Candidate Policy",
        minConfidence: 0.85,
        latencyMultiplier: 0.85,
      },
      baselinePolicy: { id: "baseline" },
    });
    assert.equal(evalReport.validSampleCount, 14);
    assert.ok(evalReport.avgLatencyDeltaMs < 0);
    assert.ok(evalReport.unreportedCostCount > 0);
    assert.equal(evalReport.knownCostDeltaUsd, 0);

    // 2d. Active mode MUST require confirm === true
    assert.throws(
      () => kernel.optimization.setPolicyMode("opt-loop-v1", "active", { confirm: false, factoryId: factory.id }),
      (err: unknown) => err instanceof OptimizationGateError && err.statusCode === 400
    );

    // 2e. Shadow first -> Active with confirm: true
    const shadowRec = kernel.optimization.setPolicyMode("opt-loop-v1", "shadow", { factoryId: factory.id });
    assert.equal(shadowRec.mode, "shadow");
    const shadowRank = kernel.optimization.rankTargets({
      factoryId: factory.id,
      role: "builder",
      taskType: "default",
    });
    assert.equal(shadowRank.mode, "shadow");
    assert.equal(shadowRank.changed, false);
    assert.equal(shadowRank.shadowDiff.wouldChange, true);
    assert.equal(shadowRank.effectiveTargets[0]?.provider, "slow-agent");
    assert.equal(shadowRank.recommendedTargets[0]?.provider, "fast-agent");

    const activeRec = kernel.optimization.setPolicyMode("opt-loop-v1", "active", {
      confirm: true,
      factoryId: factory.id,
    });
    assert.equal(activeRec.mode, "active");

    const activeRank = kernel.optimization.rankTargets({
      factoryId: factory.id,
      role: "builder",
      taskType: "default",
    });
    assert.equal(activeRank.mode, "active");
    assert.equal(activeRank.readinessBlocked, false);
    assert.equal(activeRank.changed, true);
    assert.equal(activeRank.effectiveTargets[0]?.provider, "fast-agent");
    assert.equal(activeRank.effectiveTargets[1]?.provider, "slow-agent");

    // Verify orchestrator uses active dynamic routing and emits routing.active trace event
    const activeRun = await kernel.sessions.start({
      factoryId: factory.id,
      specPath,
      wait: true,
    });
    assert.equal(activeRun.status, "passed");
    const activeDetail = await kernel.sessions.get(activeRun.sessionId, factory.id);
    const activeBuildNode = activeDetail.state.nodes?.find((n) => n.nodeId === "build");
    assert.equal(activeBuildNode?.assignedProvider, "fast-agent");
    const activeTrace = kernel.traces.get(activeRun.sessionId, { factoryId: factory.id });
    assert.ok(activeTrace.events.some((e) => e.type === "routing.active"));

    // Verify circuit breaker exclusion in rankTargets while preserving static fallback
    for (let i = 0; i < 3; i++) {
      kernel.pool.recordFailure("fast-agent::fast-v2", "simulated_429");
    }
    const circuitRank = kernel.optimization.rankTargets({
      factoryId: factory.id,
      role: "builder",
      taskType: "default",
    });
    assert.equal(circuitRank.effectiveTargets[0]?.provider, "slow-agent");
    assert.ok(circuitRank.excluded.some((e) => e.target.provider === "fast-agent"));
    kernel.pool.reset("fast-agent::fast-v2");

    // 2f. Rollback policy reverts cleanly to static order
    const rolledBackPol = kernel.optimization.rollbackPolicy("opt-loop-v1");
    assert.equal(rolledBackPol.mode, "rolled_back");
    assert.equal(kernel.optimization.policyState().activePolicyId, null);
    const afterRollbackRank = kernel.optimization.rankTargets({
      factoryId: factory.id,
      role: "builder",
      taskType: "default",
    });
    assert.equal(afterRollbackRank.mode, "disabled");
    assert.equal(afterRollbackRank.effectiveTargets[0]?.provider, "slow-agent");

    // 2g. ExperienceStore: extract -> pending_review -> approve -> rollback + reject
    const extracted = kernel.optimization.extractExperiences({ factoryId: factory.id });
    assert.ok(extracted.length >= 2);
    assert.ok(extracted.every((c) => c.status === "pending_review"));
    // Must NEVER auto-write memory.md or ADRs
    assert.equal(
      fs.readFileSync(readScopeSnapshot("project", project.id, scopeCtx).memoryPath, "utf8"),
      exactInitialMemory
    );
    assert.equal(kernel.adrs.list({ factoryId: factory.id, projectId: project.id }).length, 0);

    const lesson = extracted.find((c) => c.kind === "lesson");
    const antiPattern = extracted.find((c) => c.kind === "anti_pattern" && c.failureMode === "scope_violation");
    const otherAnti = extracted.find((c) => c.kind === "anti_pattern" && c.id !== antiPattern?.id);
    assert.ok(lesson);
    assert.ok(antiPattern);

    const approvedLesson = kernel.optimization.approveExperience(lesson.id);
    assert.equal(approvedLesson.status, "approved");
    assert.ok(
      fs
        .readFileSync(readScopeSnapshot("project", project.id, scopeCtx).memoryPath, "utf8")
        .includes(lesson.ruleText)
    );
    const rolledBackLesson = kernel.optimization.rollbackExperience(lesson.id);
    assert.equal(rolledBackLesson.status, "rolled_back");
    assert.equal(
      fs.readFileSync(readScopeSnapshot("project", project.id, scopeCtx).memoryPath, "utf8"),
      exactInitialMemory
    );

    const approvedAdr = kernel.optimization.approveExperience(antiPattern.id);
    assert.equal(approvedAdr.status, "approved");
    assert.equal(kernel.adrs.list({ factoryId: factory.id, projectId: project.id, includeInactive: false }).length, 1);
    const rolledBackAdr = kernel.optimization.rollbackExperience(antiPattern.id);
    assert.equal(rolledBackAdr.status, "rolled_back");
    assert.equal(kernel.adrs.list({ factoryId: factory.id, projectId: project.id, includeInactive: false }).length, 0);

    if (otherAnti) {
      const rejected = kernel.optimization.rejectExperience(otherAnti.id, "Not systemic");
      assert.equal(rejected.status, "rejected");
      assert.equal(rejected.rejectionReason, "Not systemic");
    }

    // 2h. Calibration & Workflow Advice (never auto-activates workflows)
    const calReport = await kernel.optimization.calibrate({ factoryId: factory.id });
    assert.ok(calReport.totalEvaluated >= 12);
    assert.ok(calReport.falsePositiveCount >= 2);
    assert.ok(calReport.recommendedMinConfidence >= 0.8);
    assert.ok(calReport.unreportedCount >= 4);

    const wfAdvice = await kernel.optimization.workflowAdvice({ factoryId: factory.id });
    assert.equal(wfAdvice.activated, false);
    assert.ok(wfAdvice.analyzedRuns >= 14);
    assert.ok(wfAdvice.recommendations.some((r) => r.category === "high_rework" || r.category === "bottleneck"));
    assert.equal(kernel.workflows.list(project.id, factory.id).length, 0);

    // 2i. HTTP + Web Console parity
    const server = await startFactoryServer({
      kernel,
      homeDir,
      host: "127.0.0.1",
      port: 0,
      writeDescriptor: false,
      enableAutonomy: false,
    });
    t.after(async () => {
      await server.close();
    });
    const authHeaders = {
      Authorization: `Bearer ${server.token}`,
      "Content-Type": "application/json",
    };

    const httpReadiness = (await (await fetch(`${server.url}/api/v1/optimization/readiness`)).json()) as DataReadinessReport;
    assert.equal(httpReadiness.ready, true);

    const httpProfiles = (await (
      await fetch(`${server.url}/api/v1/optimization/profiles/refresh`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ factoryId: factory.id }),
      })
    ).json()) as CapabilityProfilesSnapshot;
    assert.ok(httpProfiles.profiles.length >= 2);

    const httpEval = (await (
      await fetch(`${server.url}/api/v1/optimization/policies/http-opt/evaluate`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          factoryId: factory.id,
          candidatePolicy: { id: "http-opt", minConfidence: 0.9 },
        }),
      })
    ).json()) as PolicyEvaluationReport;
    assert.equal(httpEval.policyId, "http-opt");

    const missingConfirm = await fetch(`${server.url}/api/v1/optimization/policies/http-opt/mode`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ mode: "active", factoryId: factory.id }),
    });
    assert.equal(missingConfirm.status, 400);

    const httpActivate = await fetch(`${server.url}/api/v1/optimization/policies/http-opt/mode`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ mode: "active", confirm: true, factoryId: factory.id }),
    });
    assert.equal(httpActivate.status, 200);

    const httpRollback = await fetch(`${server.url}/api/v1/optimization/policies/http-opt/rollback`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(httpRollback.status, 200);
    assert.equal(((await httpRollback.json()) as ManagedPolicyRecord).mode, "rolled_back");

    const httpPolicies = (await (await fetch(`${server.url}/api/v1/optimization/policies`)).json()) as {
      activePolicyId: string | null;
      policies: ManagedPolicyRecord[];
    };
    assert.equal(httpPolicies.activePolicyId, null);
    assert.ok(httpPolicies.policies.length >= 2);

    const httpExpList = (await (await fetch(`${server.url}/api/v1/optimization/experiences`)).json()) as {
      count: number;
      experiences: ExperienceCandidate[];
    };
    assert.ok(httpExpList.count >= 2);

    const httpCal = (await (await fetch(`${server.url}/api/v1/optimization/calibration`)).json()) as DecisionCalibrationReport;
    assert.ok(httpCal.totalEvaluated >= 12);

    const httpAdvice = (await (await fetch(`${server.url}/api/v1/optimization/workflow-advice`)).json()) as WorkflowOptimizationReport;
    assert.equal(httpAdvice.activated, false);

    // Web Console HTML/JS/CSS serving includes Self-Learning & Optimization Center
    const html = await (await fetch(`${server.url}/`)).text();
    for (const id of [
      "global-optimization-section",
      "global-opt-readiness-badge",
      "global-optimization-body",
      "btn-opt-refresh-profiles",
      "btn-opt-extract-experiences",
    ]) {
      assert.ok(html.includes(`id="${id}"`), `Missing Optimization UI id #${id}`);
    }
    const globalJs = await (await fetch(`${server.url}/global.js`)).text();
    assert.ok(globalJs.includes("renderOptimizationCenter"));
    assert.ok(globalJs.includes("/api/v1/optimization/readiness"));
    assert.doesNotMatch(globalJs, /\b(Windows|Mac)\b/);

    // 2j. CLI parity (node-hidden, zero popup)
    const cliEntry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.js");
    const runCli = (args: string[]) =>
      execSilent({
        command: process.execPath,
        args: [cliEntry, ...args, "--home", homeDir],
        cwd: process.cwd(),
        timeoutSec: 15,
        mode: "node-hidden",
      });

    const cliReadiness = await runCli(["opt", "readiness", "--factory", factory.id]);
    assert.equal(cliReadiness.exitCode, 0, cliReadiness.stderr);
    assert.equal((JSON.parse(cliReadiness.stdout) as DataReadinessReport).ready, true);

    const cliProfiles = await runCli(["opt", "profiles", "--factory", factory.id]);
    assert.equal(cliProfiles.exitCode, 0, cliProfiles.stderr);
    assert.ok((JSON.parse(cliProfiles.stdout) as CapabilityProfilesSnapshot).profiles.length >= 2);

    const cliEval = await runCli(["opt", "evaluate", "cli-opt", "--factory", factory.id, "--min-confidence", "0.85"]);
    assert.equal(cliEval.exitCode, 0, cliEval.stderr);
    assert.equal((JSON.parse(cliEval.stdout) as PolicyEvaluationReport).policyId, "cli-opt");

    const cliPolicyActivate = await runCli(["opt", "policy", "activate", "cli-opt", "--confirm", "--factory", factory.id]);
    assert.equal(cliPolicyActivate.exitCode, 0, cliPolicyActivate.stderr);
    assert.equal((JSON.parse(cliPolicyActivate.stdout) as ManagedPolicyRecord).mode, "active");

    const cliPolicyRb = await runCli(["opt", "policy", "rollback", "cli-opt"]);
    assert.equal(cliPolicyRb.exitCode, 0, cliPolicyRb.stderr);
    assert.equal((JSON.parse(cliPolicyRb.stdout) as ManagedPolicyRecord).mode, "rolled_back");

    const cliCal = await runCli(["opt", "calibrate", "--factory", factory.id]);
    assert.equal(cliCal.exitCode, 0, cliCal.stderr);
    assert.ok((JSON.parse(cliCal.stdout) as DecisionCalibrationReport).totalEvaluated >= 12);

    const cliAdvice = await runCli(["opt", "workflow-advice", "--factory", factory.id]);
    assert.equal(cliAdvice.exitCode, 0, cliAdvice.stderr);
    assert.equal((JSON.parse(cliAdvice.stdout) as WorkflowOptimizationReport).activated, false);

    // 2k. MCP parity
    const callMcp = (name: string, args: Record<string, unknown>) =>
      handleMcpJsonRpc(kernel, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      });

    const mcpToolsList = await handleMcpJsonRpc(kernel, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const toolNames = ((mcpToolsList?.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name);
    for (const expectedTool of [
      "sf_opt_readiness",
      "sf_opt_profiles",
      "sf_opt_evaluate",
      "sf_opt_policy_mode",
      "sf_opt_experience_list",
      "sf_opt_experience_decide",
      "sf_opt_calibrate",
    ]) {
      assert.ok(toolNames.includes(expectedTool), `Missing MCP tool ${expectedTool}`);
    }

    const mcpReadiness = await callMcp("sf_opt_readiness", { factoryId: factory.id });
    assert.equal(
      (mcpReadiness?.result as { structuredContent: DataReadinessReport }).structuredContent.ready,
      true
    );

    const mcpProfiles = await callMcp("sf_opt_profiles", { factoryId: factory.id, refresh: true });
    assert.ok(
      (mcpProfiles?.result as { structuredContent: CapabilityProfilesSnapshot }).structuredContent.profiles.length >= 2
    );

    const mcpEval = await callMcp("sf_opt_evaluate", {
      policyId: "mcp-opt",
      factoryId: factory.id,
      candidatePolicy: { id: "mcp-opt", minConfidence: 0.9 },
    });
    assert.equal(
      (mcpEval?.result as { structuredContent: PolicyEvaluationReport }).structuredContent.policyId,
      "mcp-opt"
    );

    const mcpMode = await callMcp("sf_opt_policy_mode", {
      policyId: "mcp-opt",
      mode: "shadow",
      factoryId: factory.id,
    });
    assert.equal(
      (mcpMode?.result as { structuredContent: ManagedPolicyRecord }).structuredContent.mode,
      "shadow"
    );

    const mcpExpList = await callMcp("sf_opt_experience_list", { factoryId: factory.id });
    assert.ok(
      (mcpExpList?.result as { structuredContent: { count: number } }).structuredContent.count >= 2
    );

    const mcpCal = await callMcp("sf_opt_calibrate", { factoryId: factory.id });
    assert.ok(
      (mcpCal?.result as { structuredContent: DecisionCalibrationReport }).structuredContent.totalEvaluated >= 12
    );

    // Ensure policies.json clean on disk via PolicyManager
    const pm = new PolicyManager(homeDir);
    assert.equal(pm.getActivePolicy(), undefined);
  });
});
