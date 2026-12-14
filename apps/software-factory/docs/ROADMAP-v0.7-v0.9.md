# Software Factory Architecture & Milestone Specification (v0.7 – v0.9)

Package: `@5102a/software-factory` (v0.9.0)

This specification documents the implemented architecture, key modules, five-surface APIs, safety invariants, and verification exit criteria across the **v0.7 (Autonomous Operations)**, **v0.8 (Parallel Delivery & Auto-Integration)**, and **v0.9 (Governed Self-Learning & Optimization)** milestones.

---

## 1. Milestone Overview

| Milestone | Theme | Core Capabilities | Trial Gate |
| --- | --- | --- | --- |
| **v0.7** | Autonomous Operations | Single-instance `daemon.lock` & graceful restart, multi-end version coherence, global pool leases & smart circuit breaker, event-driven `AutonomousScheduler`, `TaskWatchdog`, crash recovery & `needs_reconciliation` gate, `ExceptionCenter`, `QuietNotifier`, requirement decomposition, trace analytics, `PersistentTraceIndex`, authorized sandbox replay, and Global Scheduling Center Web UI. | `tests/v07-autonomous-trial.test.ts` |
| **v0.8** | Parallel Delivery & Auto-Integration | DAG planner & validator (`validateDag`, critical path), glob NFA write-scope mutexes (`ScopeLockManager`), `IntegrationCoordinator` (topological merge, conflict classifier, post-integration QA gate, selective transitive rollback), `ParallelService` (`kernel.parallel`), scheduler DAG step advancement, and Parallel DAG Swimlane UI. | `tests/v08-parallel-trial.test.ts` |
| **v0.9** | Governed Self-Learning & Optimization | Cold-start Data Readiness Gate, `CapabilityProfile` builder (P50/P95 & honest cost accounting), multi-objective `rankTargetsDynamically` (`disabled` / `shadow` / `active`), `ExperienceStore` (governed extract/approve/rollback to `memory.md` & ADRs), `adviseWorkflowOptimizations`, `calibrateDecisions`, `evaluatePolicyOffline` & `PolicyManager`, orchestrator dynamic routing hook, and Self-Learning & Optimization Web UI. | `tests/v09-closed-loop-trial.test.ts` |

---

## 2. Milestone Architecture & Key Modules

All source paths below are relative to `apps/software-factory/`.

### 2.1 v0.7 — Autonomous Operations

1. **Single-Instance Daemon, Lifecycle & Version Coherence (M1)**
   - [`src/daemon/lock.ts`](../src/daemon/lock.ts): Atomic exclusive `daemon.lock` (`pid`, `nonce`, `startedAt`, `version`), stale-lock detection via `isPidAlive(pid)` (`process.kill(pid, 0)`), and safe release (`DaemonLockError` on live collision).
   - [`src/daemon/version.ts`](../src/daemon/version.ts): Deterministic `computeBuildFingerprint(packageRoot)` across `package.json`, `dist/src/cli.js`, and `web/index.html`; read-only `inspectVersionCoherence()` comparing local package, running daemon (`/api/v1/health` + `daemon.json`), Web static assets, global `sf` CLI on `PATH`, and reachable AetherDesk peers; explicit `planUpgradeOrRollback()`, `recordVersionSnapshot()`, and `rollbackVersion()` backed by `~/.software-factory/version-history.json`.
   - [`src/daemon/lifecycle.ts`](../src/daemon/lifecycle.ts): `readDaemonDescriptor()`, `getDaemonStatus()`, `stopDaemon()` (authenticated `POST /api/v1/daemon/shutdown` with graceful drain and bounded fallback), `startDaemonDetached()` (`windowsHide: true`, `stdio: "ignore"`), and `restartDaemon()`.

2. **Global Pool, Scheduler, Watchdog & Crash Recovery (M2)**
   - [`src/runtime/pool-runtime.ts`](../src/runtime/pool-runtime.ts): `GlobalPoolRuntime` persisted atomically to `<homeDir>/pool-runtime.json`. Keys by `providerModelKey(providerId, model)` and optional `quotaBucketKey`. Implements per-key circuit breaker (`closed` → `open` → `half_open` single-probe → `closed`, default `failureThreshold: 3`, `backoffBaseMs: 30_000`, `maxCooldownMs: 900_000`) and TTL concurrency leases (`PoolLease`, `DEFAULT_LEASE_TTL_MS`, `DEFAULT_MAX_CONCURRENCY: 4`) with automatic expired-lease reaping.
   - [`src/runtime/scheduler.ts`](../src/runtime/scheduler.ts): `AutonomousScheduler` with file-backed `scheduler.lock` (`DEFAULT_SCHEDULER_INTERVAL_MS: 5000`, `DEFAULT_MAX_CONCURRENT_RUNS: 4`). Combines `FactoryEventBus` event triggers with fallback timer ticks to resume eligible `waiting_inputs` runs (after fresh `receiptDigest` and `staleChecks` verification), dispatch queued WorkOrders, and advance active `ParallelPlan` DAG tasks.
   - [`src/runtime/watchdog.ts`](../src/runtime/watchdog.ts): `TaskWatchdog` monitoring `heartbeat.json` (`DEFAULT_SILENT_TIMEOUT_MS: 120_000`), live owner PIDs, run deadlines, and optional remote peer probes, emitting structured alerts (`healthy`, `stalled`, `owner_dead`, `timeout`, `remote_unreachable`).
   - [`src/runtime/recovery.ts`](../src/runtime/recovery.ts): `reconcileRun()` and `reconcileOnStartup()` inspecting interrupted `running` runs after crashes or restarts. Cleanly separates `safe_auto_resume` from `needs_reconciliation` (`reconciliation.json`).
   - [`src/runtime/exceptions.ts`](../src/runtime/exceptions.ts): `ExceptionCenter` aggregating `approval_required`, `needs_reconciliation`, `watchdog_stall`, `circuit_open`, `run_failed`, and `blocked_wait` items with deduplication, acknowledgment, and resolution hooks (`resolveKernelException()`).
   - [`src/runtime/notifier.ts`](../src/runtime/notifier.ts): `QuietNotifier` subscribing to `FactoryEventBus` with `60_000ms` deduplication and silent suppression of noisy intermediate stage/stream events, surfacing only `human_intervention_required`, `critical_failure`, and `delivery_completed`.
   - [`src/delivery/decompose.ts`](../src/delivery/decompose.ts): `decomposeRequirement()` converting a requirement into scoped child WorkOrders under `specs/decomposed/`, enforcing Yellow/Green vs. Red risk gates (`CandidateWorkOrderRecord` when `riskLevel === "red"` vs. `QueuedWorkOrderRecord` queue).

3. **Trace Analytics, Persistent Index, Sandbox Replay & Global Console (M3)**
   - [`src/trace/analytics.ts`](../src/trace/analytics.ts): `compareRuns()` (span/check/route/latency/cost deltas), `diagnoseTrace()` (`FailureMode` taxonomy and root-cause hints), `analyzeCriticalPath()` (critical path, stage/node timing summaries, wait ratio), and `summarizeCostAndCoverage()` (honest cost aggregation with `unreportedCount` and `coverageRate`).
   - [`src/trace/index-store.ts`](../src/trace/index-store.ts): `PersistentTraceIndex` persisted atomically in `<runsDir>/.trace-index.json` with mtime/size stamp invalidation for fast filtered trace queries without full directory re-scans.
   - [`src/trace/sandbox.ts`](../src/trace/sandbox.ts): `prepareSandboxReplay()` and `cleanupSandboxReplay()` creating an isolated detached temporary Git worktree at `baseSha` in `verify-only` mode.
   - [`web/global.js`](../web/global.js), [`web/global.css`](../web/global.css), [`web/index.html`](../web/index.html): Global Scheduling Center (**全局调度中心**), Exception Center, Pool & Circuit Breakers, Quiet Notifications inbox, Trace Analytics / Critical Path / Compare views, and Version Coherence modal.

---

### 2.2 v0.8 — Parallel Delivery & Auto-Integration

- [`src/parallel/dag.ts`](../src/parallel/dag.ts): `ParallelPlan` and `DagTaskNode` model (`isolate` / `fail_fast` failure policies), `validateDag()` (cycle path detection + deterministic topological ordering), `getReadyTasks()`, `getTransitiveDependents()`, and `annotateDagCriticalPath()`.
- [`src/parallel/scope-locks.ts`](../src/parallel/scope-locks.ts): NFA-compiled glob intersection (`globsOverlap`, `pathsOverlap`), static pre-check (`detectScopeOverlaps`, `resolveScopeOverlaps` supporting `shared_lock` vs. `auto_serialize`), and `ScopeLockManager` (atomic file-backed `claim` + `writeJsonAtomic` TTL mutexes with `DEFAULT_SCOPE_LOCK_TTL_MS: 300_000`).
- [`src/parallel/integrator.ts`](../src/parallel/integrator.ts): `IntegrationCoordinator` managing `prepareIntegrationWorktree()`, `mergeBranchIntoIntegration()`, `classifyConflict()` (`mechanical_resolvable` vs. `escalate_human` based on `forbiddenPaths`, `DEFAULT_HIGH_RISK_PATHS`, `riskLevel === "red"`, and `DEFAULT_MECHANICAL_FILE_THRESHOLD: 5`), `runPostIntegrationQa()` (deterministic + holdout + optional review hook via `execSilent` / `execShellSilent`), `integrateBranches()`, and `rollbackBranch()` (selective transitive rollback preserving passed sibling branches).
- [`src/parallel/service.ts`](../src/parallel/service.ts): `createParallelApi(kernel)` (`kernel.parallel`) persisting plans under `<runsDir>/.parallel/<planId>.json`, coordinating `plan`, `list`, `get`, `step`, `run`, `integrate`, and `rollback`, and routing `escalate_human` conflicts to `ExceptionCenter` and `QuietNotifier`.
- [`web/trace-graph.js`](../web/trace-graph.js) & [`web/trace-graph.css`](../web/trace-graph.css): `buildParallelDagLayout()` and `renderParallelDagGraph()` rendering parallel DAG swimlanes, write-scope lock badges, integration merge gate status, and selective rollback timelines inside Global Scheduling Center.

---

### 2.3 v0.9 — Governed Self-Learning & Optimization

- [`src/optimization/readiness.ts`](../src/optimization/readiness.ts): `evaluateDataReadiness()` and `assertDataReadinessForActivation()`. Filters out synthetic/mock/fixture traces and incomplete-coverage traces (`minCoverageRate` default `0.8`), buckets valid real runs by `role × taskType`, and enforces `minSamplesPerBucket` (default `10`) and `minTotalValidSamples` (default `10`).
- [`src/optimization/profiler.ts`](../src/optimization/profiler.ts): `buildCapabilityProfiles()`, `saveCapabilityProfiles()`, and `loadCapabilityProfiles()` computing `firstPassRate`, `avgRepairRounds`, `p50DurationMs`, `p95DurationMs`, `avgKnownCostUsd` (`null` when unreported), `reportedCostCount`, `unreportedCostCount`, and `failureModes` per `(providerId, model, role, taskType)` persisted atomically to `<homeDir>/optimization/profiles.json`.
- [`src/optimization/router.ts`](../src/optimization/router.ts): `rankTargetsDynamically()` supporting `RouterMode` (`"disabled" | "shadow" | "active"`) and weighted scoring (`DEFAULT_ROUTER_WEIGHTS`: `successRate: 0.4`, `latency: 0.2`, `cost: 0.15`, `circuitHealth: 0.15`, `currentLoad: 0.1`). Enforces `denyList` / `allowList` / open-circuit exclusion before scoring, treats missing cost neutrally, preserves mandatory static `fallbackTargets`, and emits `shadowDiff` in `"shadow"` mode.
- [`src/optimization/experience.ts`](../src/optimization/experience.ts): `ExperienceStore` persisted at `<homeDir>/optimization/experiences.json`. Extracts deduplicated `lesson` and `anti_pattern` candidates into `"pending_review"`, commits approved items to `memory.md` (`writeScopeMemory`) or ADRs (`recordAdr`) with pre-mutation snapshots, and supports clean `rollback()` restoring exact prior `memory.md` content or superseding/deprecating the created ADR.
- [`src/optimization/workflow-advisor.ts`](../src/optimization/workflow-advisor.ts): `adviseWorkflowOptimizations()` combining `analyzeCriticalPath()` and per-node rework/skip statistics (`bottleneck`, `high_rework`, `redundant_node`) and optionally saving a non-activated candidate draft (`activated: false`).
- [`src/optimization/calibration.ts`](../src/optimization/calibration.ts): `calibrateDecisions()` joining `DecisionExecutionResult` records against downstream and human-override outcomes to compute `falsePositiveRate`, `falseNegativeRate`, confidence calibration buckets (`[0.5-0.7)`, `[0.7-0.85)`, `[0.85-1.0]`), honest cost/latency summaries, and `recommendedMinConfidence`.
- [`src/optimization/evaluator.ts`](../src/optimization/evaluator.ts): `evaluatePolicyOffline()` for side-effect-free historical dataset replay (`successRateDelta`, `avgLatencyDeltaMs`, `interventionRateDelta`, `knownCostDeltaUsd`) and `PolicyManager` (`<homeDir>/optimization/policies.json`) governing `disabled → shadow → active → rolled_back`.
- [`src/optimization/service.ts`](../src/optimization/service.ts) & [`src/engine/orchestrator.ts`](../src/engine/orchestrator.ts): `createOptimizationApi(kernel)` (`kernel.optimization`) and `resolveEngineDynamicRouting()` emitting `routing.shadow` / `routing.active` trace events and `decisions/routing-<nodeId>.json` artifacts during execution.
- [`web/global.js`](../web/global.js), [`web/global.css`](../web/global.css), [`web/index.html`](../web/index.html): Self-Learning & Optimization (**自优化与策略中心**) panel displaying Data Readiness status, Capability Profiles, Policy evaluation/shadow/activate/rollback controls, Candidate Experiences review/rollback, System One Calibration, and Workflow Advice.

---

## 3. Five-Surface API Reference

| Surface | v0.7 Autonomous Operations | v0.8 Parallel Delivery | v0.9 Optimization & Learning |
| --- | --- | --- | --- |
| **SDK** (`@5102a/software-factory/sdk`) | `kernel.daemon.*`, `kernel.version.*`, `kernel.pool`, `kernel.exceptions`, `kernel.notifications`, `kernel.recovery.*`, `kernel.requirements.decompose()`, `kernel.traces.{compare,diagnose,criticalPath,costCoverage,sandboxReplay}`, `buildGlobalOverview()` | `kernel.parallel.{plan,list,get,step,run,integrate,rollback}`, `validateDag`, `detectScopeOverlaps`, `ScopeLockManager`, `IntegrationCoordinator` | `kernel.optimization.{readiness,profiles,rankTargets,registerPolicy,evaluatePolicy,policies,setPolicyMode,rollbackPolicy,experiences,extractExperiences,approveExperience,rejectExperience,rollbackExperience,calibrate,workflowAdvice}` |
| **CLI** (`sf`) | `sf daemon status\|start\|stop\|restart`, `sf version check\|history\|rollback`, `sf pool status\|reset`, `sf scheduler status\|tick`, `sf exceptions list\|ack\|resolve`, `sf notifications list\|read\|read-all`, `sf requirement decompose`, `sf trace compare\|diagnose\|critical-path\|cost-coverage` | `sf parallel plan\|list\|status\|run\|integrate\|rollback` | `sf opt readiness\|profiles\|evaluate\|policy\|experience\|calibrate\|workflow-advice` |
| **MCP** (`src/mcp/handler.ts`) | `sf_daemon_status`, `sf_version_check`, `sf_global_overview`, `sf_pool_status`, `sf_pool_reset_breaker`, `sf_scheduler_status`, `sf_scheduler_tick`, `sf_exceptions_list`, `sf_exception_resolve`, `sf_notifications_list`, `sf_requirement_decompose`, `sf_trace_compare`, `sf_trace_diagnose`, `sf_trace_critical_path`, `sf_trace_cost_coverage` | `sf_parallel_plan`, `sf_parallel_list`, `sf_parallel_status`, `sf_parallel_integrate`, `sf_parallel_rollback` | `sf_opt_readiness`, `sf_opt_profiles`, `sf_opt_evaluate`, `sf_opt_policy_mode`, `sf_opt_experience_list`, `sf_opt_experience_decide`, `sf_opt_calibrate`, `sf_opt_workflow_advice` |
| **HTTP / WS** (`src/server/index.ts`) | `POST /api/v1/daemon/shutdown`, `GET /api/v1/version/check`, `POST /api/v1/version/upgrade`, `GET /api/v1/global/overview`, `GET /api/v1/global/cost-coverage`, `GET /api/v1/pool/runtime`, `POST /api/v1/pool/breakers/:key/reset`, `GET /api/v1/scheduler/status`, `POST /api/v1/scheduler/tick`, `GET /api/v1/exceptions`, `POST /api/v1/exceptions/:id/{ack,resolve}`, `GET /api/v1/notifications`, `POST /api/v1/notifications/{read-all,:id/read}`, `POST /api/v1/factories/:id/delivery/requirements/:reqId/decompose`, `GET /api/v1/factories/:id/traces/compare`, `GET /api/v1/factories/:id/traces/:runId/{diagnose,critical-path}`, `POST /api/v1/factories/:id/traces/:runId/sandbox-replay`, WS `/api/v1/ws` | `GET /api/v1/factories/:id/parallel/plans`, `POST /api/v1/factories/:id/parallel/plans`, `GET /api/v1/factories/:id/parallel/plans/:planId`, `POST /api/v1/factories/:id/parallel/plans/:planId/{run,integrate,rollback}` | `GET /api/v1/optimization/readiness`, `GET /api/v1/optimization/profiles`, `POST /api/v1/optimization/profiles/refresh`, `GET /api/v1/optimization/policies`, `POST /api/v1/optimization/policies`, `POST /api/v1/optimization/policies/:id/{evaluate,mode,rollback}`, `GET /api/v1/optimization/experiences`, `POST /api/v1/optimization/experiences/extract`, `POST /api/v1/optimization/experiences/:id/{approve,reject,rollback}`, `GET /api/v1/optimization/calibration`, `GET /api/v1/optimization/workflow-advice` |
| **Web Console** (`web/`) | Global Scheduling Center (`web/global.js`), Version Coherence Modal, Exception Center, Pool & Circuit Breakers, Quiet Notifications, Trace Analytics & Critical Path | Parallel DAG Swimlane & Merge Gate Graph (`renderParallelDagGraph` in `web/trace-graph.js` + `web/global.js`) | Self-Learning & Optimization section (`web/global.js` + `web/index.html`) |

All mutating HTTP routes require Bearer/`X-SF-Token` authentication (`~/.software-factory/daemon.json`) and same-origin protection.

---

## 4. Safety, Governance & Permission Invariants

1. **Green / Yellow / Red Tiering & Config Monotonicity**
   - Configuration precedence is strictly `Factory < Pipeline < Project < WorkOrder`.
   - Security boundaries (`forbiddenPaths`, role `tools.deny`, `mcpServers.deny`) are union-only and monotonic across layers.
   - Red-risk decomposed tasks (`riskLevel === "red"`) are held as `CandidateWorkOrderRecord` (`status: "pending_approval"`) and are never auto-enqueued for unattended execution.

2. **`paused_for_approval` Non-Bypass & `escalate_human` Guardrails**
   - `AutonomousScheduler` exclusively evaluates `waiting_inputs` sessions with resumable wait reasons (`dependencies`, `resources`, `external_inputs`, `verifier_environment`) and **never** advances `paused_for_approval` runs.
   - `resumeRun` rejects resuming a `paused_for_approval` run unless explicit `approve: true` is provided and receipt/scope/expiry checks pass.
   - In parallel integration, any conflict touching `forbiddenPaths`, `highRiskPaths`, `riskLevel === "red"` tasks, or exceeding `mechanicalFileThreshold` is classified as `escalate_human` (`requiresHumanDecision: true`): `IntegrationCoordinator` aborts the partial merge cleanly, refuses to run post-integration QA or force-merge, transitions the plan to `conflict_escalated`, raises an `ExceptionCenter` / `QuietNotifier` item, and is skipped by `AutonomousScheduler`.

3. **`needs_reconciliation` Side-Effect Safety**
   - During crash recovery (`reconcileRun` / `reconcileOnStartup`), runs with a live `trace-owner.json` PID are skipped (`skipped_live`).
   - Interrupted runs with a clean worktree, non-mutating side effects (`decision_audit`, `test_report`, `compiled_config`), and pre-build stage (`intake`, `plan`, `verify`) may transition to `safe_auto_resume` (`waiting_inputs`).
   - Interrupted runs with dirty worktree files, post-build execution stages, or external/mutating side effects are marked `needs_reconciliation` with a persisted `reconciliation.json` report and are **never** auto-resumed by `AutonomousScheduler`.

4. **Authorized Sandbox Replay Isolation**
   - Default trace replay (`kernel.traces.replay`) is strictly read-only and never executes tools or models.
   - `prepareSandboxReplay()` and `POST /api/v1/factories/:id/traces/:runId/sandbox-replay` require an explicit `{ authorized: true }` boolean (HTTP returns `400` if omitted/non-boolean, `403` if `false`).
   - Sandboxes run in a detached temporary Git worktree at `baseSha` with `commitMode: "verify-only"` and `externalSideEffectsBlocked: true` (`commit`, `push`, `deploy`, `external_side_effect` blocked).

5. **Cold-Start Data Readiness Gate & Governed Self-Learning**
   - `evaluateDataReadiness()` excludes synthetic/mock/fixture traces and traces below `minCoverageRate` (default `0.8`), requiring `minSamplesPerBucket` (default `10`) and `minTotalValidSamples` (default `10`).
   - `PolicyManager.setMode(..., "active", ...)` rejects activation unless **both** `readinessReady === true` and explicit `confirm === true` are satisfied.
   - In `"shadow"` mode, `rankTargetsDynamically()` returns the original static target order unchanged (`effectiveTargets`) while recording `routing.shadow` diagnostics. In `"active"` mode, if cold-start readiness is not met, routing falls back safely to the static target chain (`cold_start_blocked`), and mandatory static `fallbackTargets` are always preserved.
   - `ExperienceStore` stages extracted lessons/anti-patterns strictly in `"pending_review"` (never auto-writing to `memory.md` or ADRs), requires explicit `approve()`, and supports atomic `rollback()`.
   - `adviseWorkflowOptimizations()` generates recommendations and non-active drafts (`activated: false`) and never auto-activates workflows.
   - Cost accounting is strictly honest: missing costs remain `null` and increment `unreportedCostCount` / `unreportedCount` rather than fabricating `$0`.

6. **Windows Zero-Popup & OSS Hygiene**
   - All child-process invocations (`git`, CLI providers, detached daemon startup, global CLI probing) execute via `execSilent` / `execShellSilent` or `windowsHide: true` with no interactive prompts or console window flashes.
   - Tests run exclusively against isolated `os.tmpdir()` directories and synthetic fixtures.

---

## 5. Verification & Exit Criteria

1. **Typecheck, Build & Full Test Suite**:
   - `pnpm --dir apps/software-factory run typecheck` exits `0`.
   - `pnpm --dir apps/software-factory run build` exits `0`.
   - `pnpm --dir apps/software-factory run test:all` exits `0` with zero failed or skipped tests, including the milestone end-to-end trials:
     - `tests/v07-autonomous-trial.test.ts` (crash recovery, `needs_reconciliation` non-resume, `paused_for_approval` non-bypass, pool breaker & lease reclamation, scheduler dispatch, exception resolution, authorized sandbox replay).
     - `tests/v08-parallel-trial.test.ts` (3-branch parallel DAG plan, static overlap detection, worktree execution, auto-integration + QA gate, selective transitive rollback preserving siblings, `escalate_human` conflict guardrail, HTTP/CLI/MCP/Web parity).
     - `tests/v09-closed-loop-trial.test.ts` (cold-start gate rejection, capability profiling, offline policy evaluation, `shadow` zero-side-effect vs. `active` routing + `rollback`, experience extract/approve/rollback, decision calibration, workflow advisor non-auto-activation, HTTP/CLI/MCP parity).
2. **Clean Package Verification**:
   - `python -I -B .agents/skills/software-factory-ops/scripts/verify_package.py apps/software-factory` returns `"status": "pass"`, confirming `npm pack` excludes `tests/`, `runs/`, and `.env*` and that `@5102a/software-factory/sdk`, `/server`, `/mcp`, and `sf --help` work from an isolated consumer install.
3. **OSS Hygiene & Diff Cleanliness**:
   - `python -I -B .agents/skills/oss-hygiene-check/scripts/check_oss_hygiene.py apps/software-factory` reports `0` findings.
   - `git diff --check` exits `0` with zero trailing whitespace or conflict markers.
