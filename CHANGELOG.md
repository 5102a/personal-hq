# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
for publishable packages such as `@5102a/software-factory`.

## [Unreleased]

### Added

- Opt-in AgentOS bindings for local Software Factory providers. The root and `/sdk` exports now include `managedProvider`, `checkAgentOs`, `AgentOsBinding` and `FactoryRole`. Personal Agent can register project factories and check the configured route.
- Personal Memory with local snapshot search, task handoff, a read-only Persona adapter and synthetic CLI and MCP examples.
- Software Factory P0–P5 roadmap, offline paired benchmark and PA delegation contract with synthetic fixtures.
- Restricted PA delegation for isolated ACP audio mastering and AAP loopback browser checks, with durable operation identity, cancellation and evidence recovery.
- Local Personal Agent CLI with SQLite-backed goals, dependency checks, handoff history, scoped SF delegation and read-only AD task observations.
- SF host crash recovery tests and a bounded synthetic PA soak probe.
- Opt-in local PA delegation through a scoped HTTP listener, SDK and `sf pa`. The host admits each revision separately and verifies retained worktrees, independent reviews and per-criterion evidence.
- Opt-in Claude checkpoints resume verified turns across processes. Native A2A can recover a completed patch from the original task, confirm cancellation and suppress duplicate requests. Explicit takeover preserves the original scope and independent verification.
- Optional read-only Codex patch delivery, reproducible CLI trials and receipt checks for timing, token coverage and external acceptance.
- Opt-in Native WorkOrder execution for local CLI and AetherDesk A2A, with mode selection recorded in run receipts. Legacy orders and auto selection retain the managed pipeline.

### Fixed

- Preserve preview-only runs across intake approval and startup recovery so confirmation cannot accidentally start a build.
- Record pinned revision checks as factory-managed verification and reject changed execution selections during recovery.
- A local CLI builder can report missing input with `SF_WAITING_INPUTS` on the first line. A clean build stops before verification. Resolve the request and start a new run. Partial edits remain available for inspection.
- Streaming verifier output refreshes the watchdog heartbeat without copying check or holdout text into the trace.

## [0.11.0] - 2026-12-17

### Added

- **Composable Pipelines, Three-Gate Checkpoints & Observation Autonomy**: Added `sf flow` (`list|runs|show|diff|recommend|preview|start|status|explain|resume|cancel|retry`), composition compiler/runtime/recovery, three-gate delivery checkpoints, and observation-driven autonomy controls.
- **Mandatory Visual Acceptance Gate (`sf visual-check`)**: Added deterministic visual acceptance verification for UI changes before delivery sign-off.
- **Configurable Watchdog Silent Timeout**: Raised default `TaskWatchdog` silent timeout from `120s` to `300s` (`DEFAULT_SILENT_TIMEOUT_MS = 300_000`), and exposed `--watchdog-silent-timeout-ms <ms>` on `sf serve` / `sf daemon start|restart` plus `SF_WATCHDOG_SILENT_TIMEOUT_MS` env override with strict bounds validation.
- **Claude Review Streaming Wrapper & Desensitized Decision Diagnostics**: Added `scripts/claude-review.mjs` and `src/adapters/claude-review.ts` streaming idle/deadline guard, and added `diagnoseReviewDecisionFailure()` emitting desensitized `invalid_decision_diag` events (including fail-closed detection of empty `structured_output` alongside non-empty `result`).

### Fixed

- **Antigravity (`agy >= 1.5.32`) Headless Permission Denial Envelopes**: Detect `denied_actions` / `permission_denials` with empty responses explicitly and surface actionable read-only sandbox remediation (`scripts/agy-headless-contract-check.mjs`).
- **Web Console Readability**: Humanized web console labels, badges, and status summaries across session, exception, and composition views.
- **macOS Sandbox Preflight Docs**: Documented `sandbox-exec` read-only preflight troubleshooting.

## [0.10.0] - 2026-12-17

### Added

- Use `sf verify-revision`, `sessions.verifyRevision` or `sf_verify_revision` to check two full Git commit IDs in an isolated checkout. The operation runs the required checks and independent review without dispatching a builder, repairing files or creating commits.
- Check logs and review evidence are preserved by round and attempt. Reviews bind to the exact inputs, changes and checks presented to the reviewer.
- A trusted host can bind delivery observations to a verified revision. Session and requirement views distinguish local verification, pipeline progress, delivery and live status. A changed upstream result invalidates older downstream evidence.
- `sf session approval-audit` reports approval provenance. Factories can opt into `runtime.approvalProvenance: strict` to require a matching host grant.
- `sf session reconcile` and `sf_reconcile_run` inspect lost executions. Applying a recovery requires explicit confirmation of the inspected snapshot.

### Changed

- Plan previews require an explicit `--continue-plan` step. Yellow gates still require separate approval.
- Startup recovery defaults to `manual`. An unresolved owner, lease or external action keeps its scheduling slot. Silence alone cannot trigger a retry.
- Review routes must provide isolation evidence. An unsupported route or a rejection without a verified code reference stops automatic repair.

## [0.9.2] - 2026-12-16

### Fixed

- Independent reviews require a boolean `approved`. Invalid or contradictory decisions stop the run with `review_invalid_decision` before fallback, repair or commit. Valid rejections keep their normal review and repair flow.
- Trace diagnostics recognize earlier read-only runner reports of invalid decisions without rewriting historical journals.

## [0.9.1] - 2026-12-16

### Fixed

- Local CLI and verification tasks now propagate cancellation and enforce execution budgets during a call. POSIX runners track observed descendants across process groups, stop excessive process growth and verify cleanup before returning. The package includes the Windows background runner.
- A failed CLI launch can use a configured fallback. The factory stops automatic redispatch when a command may have changed the workspace. Codex repair attempts use independent output files.
- Trace diagnostics distinguish the first failure from the final stop reason, preserve delivery retries, and show when a host action still needs a matching receipt. Older approval reminders point to later local passes without deciding the approval.
- Structured CLI usage reports now contribute to token and cost totals. Partial reports stay marked incomplete. Build fingerprints include nested runtime modules and served Web assets.

## [0.9.0] - 2026-12-15

### Added

- **Cold-Start Data Readiness Gate, Capability Profiler & Multi-Objective Dynamic Router (`src/optimization/readiness.ts`, `profiler.ts`, `router.ts`)**:
  - Added `evaluateDataReadiness()` and `assertDataReadinessForActivation()` to filter synthetic/mock/fixture runs and incomplete-coverage traces (`minCoverageRate`, default `0.8`), enforcing per-bucket (`role × taskType`) and total valid sample thresholds (`minSamplesPerBucket` / `minTotalValidSamples`, default `10`) before allowing active optimization.
  - Added `buildCapabilityProfiles()` to aggregate Role Ledger entries and Trace summaries/diagnoses into P50/P95 latency, `firstPassRate`, `avgRepairRounds`, failure-mode distributions, and honest cost metrics (`avgKnownCostUsd`, `reportedCostCount`, `unreportedCostCount` without fabricating `$0`), persisted atomically to `~/.software-factory/optimization/profiles.json`.
  - Added `rankTargetsDynamically()` supporting `disabled`, `shadow` (zero routing side effects with `shadowDiff`), and `active` modes with weighted multi-objective scoring (`successRate`, `latency`, `cost`, `circuitHealth`, `currentLoad`), `allowList`/`denyList`/open-circuit guardrails, mandatory static `fallbackTargets` preservation, and automatic `cold_start_blocked` fallback.
- **Governed Self-Learning, Workflow Advisor, Decision Calibration & Offline Policy Evaluator (`src/optimization/experience.ts`, `workflow-advisor.ts`, `calibration.ts`, `evaluator.ts`)**:
  - Added `ExperienceStore` (`~/.software-factory/optimization/experiences.json`) to extract deduplicated `lesson` and `anti_pattern` candidates into `pending_review`, apply approved items to scoped `memory.md` or ADRs with pre-mutation snapshots, and cleanly `rollback()` prior memory or supersede/deprecate created ADRs.
  - Added `adviseWorkflowOptimizations()` to surface chronic bottlenecks, high-rework nodes, and redundant nodes from trace critical paths and optionally save non-activated candidate drafts (`activated: false`).
  - Added `calibrateDecisions()` to compute `falsePositiveRate`, `falseNegativeRate`, confidence calibration buckets (`[0.5-0.7)`, `[0.7-0.85)`, `[0.85-1.0]`), honest cost totals, and `recommendedMinConfidence` hints.
  - Added `evaluatePolicyOffline()` for side-effect-free dataset replay and `PolicyManager` (`disabled → shadow → active → rolled_back`) requiring both `readinessReady === true` and explicit `confirm === true` to activate, with single-step rollback.
- **Optimization Orchestration, Five-Surface Parity & Closed-Loop Trial (`src/optimization/service.ts`, `src/engine/orchestrator.ts`, `web/global.js`, `tests/v09-closed-loop-trial.test.ts`)**:
  - Exposed `kernel.optimization`, wired `resolveEngineDynamicRouting()` (`routing.shadow` / `routing.active` trace events and `decisions/routing-<nodeId>.json` artifacts), added CLI (`sf opt ...`), MCP (`sf_opt_*`), and authenticated HTTP routes (`/api/v1/optimization/...`), and added the **自优化与策略中心** panel in the Web Control Panel.
  - Added `apps/software-factory/docs/ROADMAP-v0.7-v0.9.md` documenting the v0.7–v0.9 architecture, five-surface APIs, safety invariants, and exit criteria.

## [0.8.0] - 2026-12-15

### Added

- **Parallel Task DAG & Glob NFA Write-Scope Mutexes (`src/parallel/dag.ts`, `src/parallel/scope-locks.ts`)**:
  - Added `ParallelPlan` and `DagTaskNode` (`isolate` / `fail_fast` failure policies), `validateDag()` with cycle detection and deterministic topological ordering, `getReadyTasks()`, `getTransitiveDependents()`, and `annotateDagCriticalPath()`.
  - Added NFA-based glob intersection (`globsOverlap`, `pathsOverlap`), static pre-check resolution (`detectScopeOverlaps`, `resolveScopeOverlaps`), and atomic file-backed TTL mutexes (`ScopeLockManager`).
- **Auto-Integration Coordinator, Conflict Classifier & Selective Transitive Rollback (`src/parallel/integrator.ts`)**:
  - Added `IntegrationCoordinator` to prepare isolated `sf/integrate/...` worktrees, merge passed branches in topological order, abort partial merges cleanly on conflict, classify conflicts as `mechanical_resolvable` vs. `escalate_human`, run post-integration deterministic/holdout QA (`runPostIntegrationQa()`), and perform selective transitive rollback (`rollbackBranch()`) preserving passed sibling branches and worktrees.
- **Parallel Execution Service, Scheduler Advancement & Swimlane Console (`src/parallel/service.ts`, `src/runtime/scheduler.ts`, `web/trace-graph.js`, `web/global.js`, `tests/v08-parallel-trial.test.ts`)**:
  - Added `kernel.parallel` (`<runsDir>/.parallel/<planId>.json`), wired `AutonomousScheduler` to step ready DAG tasks under `ScopeLockManager` and pool capacity while never auto-merging `escalate_human` conflicts (routing them to `ExceptionCenter` and `QuietNotifier`).
  - Exposed HTTP (`/api/v1/factories/:id/parallel/plans...`), CLI (`sf parallel ...`), MCP (`sf_parallel_*`), and Web Console DAG swimlanes (`renderParallelDagGraph()`).

## [0.7.0] - 2026-12-15

### Added

- **Single-Instance Daemon, Lifecycle & Multi-End Version Coherence (`src/daemon/lock.ts`, `version.ts`, `lifecycle.ts`)**:
  - Added atomic `daemon.lock` with PID-liveness stale-lock recovery, `computeBuildFingerprint()`, read-only `inspectVersionCoherence()` across local package, running daemon, Web assets, global `sf` CLI, and AetherDesk peers, version history/rollback planning (`~/.software-factory/version-history.json`), detached zero-popup `startDaemonDetached()`, graceful `stopDaemon()` / `restartDaemon()`, CLI `sf daemon|version ...`, MCP `sf_daemon_status` / `sf_version_check`, and HTTP `/api/v1/daemon/shutdown` & `/api/v1/version/*`.
- **Global Pool Leases, Smart Circuit Breaker, Autonomous Scheduler, Watchdog & Crash Recovery (`src/runtime/pool-runtime.ts`, `scheduler.ts`, `watchdog.ts`, `recovery.ts`)**:
  - Added `GlobalPoolRuntime` (`~/.software-factory/pool-runtime.json`) with per-`provider::model` circuit breakers (`closed` / `open` / `half_open` single-probe, exponential backoff) and TTL concurrency leases with automatic expired-slot reclamation.
  - Added `AutonomousScheduler` (`scheduler.lock`), `TaskWatchdog` (`heartbeat.json`), and `reconcileRun()` / `reconcileOnStartup()` crash recovery enforcing `paused_for_approval` non-bypass and `needs_reconciliation` side-effect safety (`reconciliation.json`).
- **Exception Center, Quiet Notifier & Requirement Decomposition (`src/runtime/exceptions.ts`, `notifier.ts`, `src/delivery/decompose.ts`)**:
  - Added `ExceptionCenter` (`resolveKernelException()`), `QuietNotifier` (60s deduplication, noisy event suppression), and `decomposeRequirement()` (auto-enqueuing Green/Yellow tasks while holding Red tasks as `CandidateWorkOrderRecord`).
- **Trace Analytics, Persistent Index, Authorized Sandbox Replay & Global Scheduling Center (`src/trace/analytics.ts`, `index-store.ts`, `sandbox.ts`, `web/global.js`, `tests/v07-autonomous-trial.test.ts`)**:
  - Added `compareRuns()`, `diagnoseTrace()`, `analyzeCriticalPath()`, `summarizeCostAndCoverage()`, `PersistentTraceIndex` (`.trace-index.json`), and `prepareSandboxReplay()` / `cleanupSandboxReplay()` requiring explicit `{ authorized: true }` for `verify-only` temporary worktrees.
  - Added Global Scheduling Center Web Console (**全局调度中心**), Exception Center, Pool/Breaker dashboard, Quiet Notifications, Trace Analytics views, and Version Coherence modal.

## [0.6.0] - 2026-12-15

### Added

- Follow live dispatches in the Web console and inspect previous attempts, tool calls and gate decisions. Search historical runs and replay the evidence available at a chosen event sequence without executing the work again.
- Read per-run traces through the SDK, CLI, MCP and authenticated HTTP endpoints. Resume the event stream after a disconnect and inspect coverage gaps, including partial records from older runs.
- Save acceptance criteria on a project-scoped requirement. Review work orders and retries together, with separate local checks, delivery and live evidence, elapsed time, known decision costs and manual interventions.
- Save, compare and explicitly activate workflow versions. New runs pin the matching version. Switching the active version preserves earlier runs.
- Inspect node attempts, waits and evidence. Track work order dependencies, resource reservations and approval requests. Human decisions bind to the current receipt, scope and expiry.
- Map existing project guides, repository checks and delivery history into a candidate workflow. Replay held-out cases and inspect node readiness before optionally trying trusted checks in a temporary copy.
- Resume eligible waits from local events after checking current inputs, permissions and the Git baseline. The Web console can discover unregistered factories under the active home and display node evidence.

### Changed

- The daemon periodically reconciles pending trace records without resuming work. Live views flag unconfirmed execution owners and pending business evidence.
- After dispatch, fallback requires explicit evidence that retrying is safe. A process without the active controller cannot mark a running task as cancelled.
- The engine now defaults to `runtime.commitMode: verify-only`. Hosts must explicitly enable `commit` to create commits. Existing v1 configurations remain readable. Paused runs without a recovery snapshot require a new plan.
- Waiting no longer consumes the execution budget. Deadlines and approval expiry still use wall time. Work orders can extend project-required checks but cannot remove them.

## [0.4.1] - 2026-12-14

### Fixed

- **Thinking-Model Compatibility in `openai-compatible` DecisionUnits**: Stop injecting `temperature: 0` by default when `reasoningEffort` is enabled (preventing HTTP 400 errors on Anthropic/Claude thinking models such as `claude-haiku-5.5` at `high` effort), and strip `temperature` cleanly on HTTP 400 compatibility retry.
- **Dynamic Runtime Version Reporting**: Read package version dynamically from `package.json` via `getPackageVersion()` in HTTP `/api/v1/health` and MCP `initialize` `serverInfo.version`.

## [0.4.0] - 2026-12-14

### Added

- **5-Scope Orthogonal Persistence (`ScopedStateStore`)**:
  - Added unified local filesystem persistence across `global`, `factory`, `project`, `pipeline`, and `role` scopes (`memory.md`, `context.json`, `state.json`, `ledger.jsonl`), keeping underlying Agents/Harnesses strictly stateless while hydrating all 5 layers plus matching ADRs into deterministic `context-bundle.json` snapshots before execution.
  - Added per-role implicit runtime metrics (`roles/<role>/state.json` tracking provider/model win rate, avg duration, and consecutive failures) and personal execution ledgers (`roles/<role>/ledger.jsonl`), plus per-attempt role artifact buckets (`runs/<run-id>/roles/<role>/attempt-N/`).
- **Dual-Mode Project Integration (`attached` & `factory-native`)**:
  - Preserves non-invasive `attached` mode for existing repositories (auto-bridging `AGENTS.md`, `CLAUDE.md`, `.cursorrules`, and project skills) while supporting repo-resident `.software-factory/` (`factory-native`) via `sf project bootstrap` and `sf project promote`.
- **Composable Fast Decision Engine (`DecisionUnit` & `DecisionGate`)**:
  - Introduced stateless, zero-side-effect fast decision units configurable in `agents.yaml` (`decisionUnits`) across `decision-api` (native probability decision endpoints), `openai-compatible` (with configurable `reasoningEffort` & strict JSON schema), and `mcp-decision` backends with ordered fallback chains and secret-leak guards.
  - Built in composable strategies (`direct`, `exclusive_route`, `multi_select_dag`, `multi_dimension`, `three_view_majority`, `counterfactual_verify`, `hierarchical`, `conditional_cascade`, `anchor_ranking`, and `custom_graph`), bounded batching/concurrency, deterministic `fastRules` short-circuiting, and `verified_search | advisory | gate` downstream tolerance enforcement.
- **Layered ADR Decision Preference Store (`global` / `factory` / `project`)**:
  - Added Markdown+Frontmatter ADR records (`sf adr list|add|supersede`, MCP `sf_adr_list|record`, HTTP `/api/v1/adrs`) that automatically record human approval decisions, inject active precedents into both `DecisionUnit` calls and Agent context bundles, and establish Auto vs. Human escalation boundaries.
- **Explicit Pipeline Node State Machine, Worktree Registry & Side-Effect Ledger**:
  - Added `nodes[]` tracking to `RunState`, `workspaces.json` lifecycle management (`sf workspace list|prune`), and `side-effects.json` / `artifacts.jsonl` auditing (`sf artifact list`).
- **Web Control Panel Expansion**:
  - Added **五维记忆 & ADR** (5-scope memory editor, role metrics preview, ADR preference management) and **快决策 & 工作树** (DecisionUnit catalog, interactive fast-decision playground, Worktree & artifact tables), plus `attached` / `factory-native` badges and one-click Promote on Project cards.

## [0.3.0] - 2026-12-14

### Added

- **Global Shared Agent Pool (`~/.software-factory/agents.yaml`)**:
  - Multi-factory setups can now declare reusable local and cross-device AetherDesk A2A CLI providers once in `~/.software-factory/agents.yaml` and automatically inherit transport-compatible providers across managed factories (with local per-factory override support and strict `transportMode` isolation).
  - Added `kernel.agentPool`, `sf agent-pool show|path`, HTTP `GET/PUT /api/v1/agent-pool`, and MCP `sf_get_agent_pool` / `sf://agent-pool`.
- **Per-Role Model, Reasoning Effort, & Multi-Backup Fallback Chains (`RoleTarget`)**:
  - Upgraded `RoleProfile` and `RoleOverride` `primary` and `fallback` entries to accept structured `{ provider, model, reasoningEffort }` targets (100% backward-compatible with string provider IDs), enabling multi-tier fallback chains across local and remote peer CLIs (`codex`, `claude`, `agy`).
  - Added dynamic reasoning effort resolution (`none | low | medium | high | xhigh | max | auto`) with automatic escalation by WorkOrder risk level and repair round, plus runtime override via WorkOrder `pipeline.reasoningEffort`, CLI `--effort`, MCP, HTTP API, and Web Control Panel.
  - Wired native CLI parameter compilation (`agy --model/--effort`, `codex --model/-c model_reasoning_effort=...`, `claude --model/--effort`) and A2A `message.metadata` (`model`, `reasoningEffort`, `executionConfig`) forwarding.
- **Control Panel Routing & Effort Visibility**:
  - Updated the Factory Configuration & Roles view to display shared-pool badges and structured primary/backup routing chains (`[主] → [备1] → [备2]`), added dynamic effort controls on WorkOrder creation/dispatch and role compilation preview, and surfaced executed `model` and `effort` metadata in the Session Center Agent Summary list.

## [0.2.2] - 2026-12-13

### Changed

- **Unified Control Panel Design System**: Standardized spacing, surface elevation, soft-tinted semantic status pills, compact 52px topbar, and uniform card/list hierarchy across all four console views.
- **Session Center Agent Summary List**: Replaced the verbose default output dump with a concise, scannable, collapsible **Agent 摘要** timeline (one compact summary row per stage/Agent with progressive `<details>` disclosure), keeping full raw outputs collapsed on demand under **原始输出**.

## [0.2.1] - 2026-12-13

### Added

- **Live Agent Output Stream in Session Center**:
  - Added `agent.output` structured event type persisted to `events.jsonl` and `logs/agent-stream.log` and streamed live over WebSocket (`/api/v1/ws`) without redundant session refetches.
  - Added `AetherHubClient.sendMessageStream()` supporting AetherDesk A2A `message/stream` SSE incremental deltas with automatic fallback to `message/send`, plus live stdout/stderr streaming hooks in `execSilent` and all adapters (`aether-a2a`, `local-cli`, `cli-agent`, `openai-compatible`, `mock`).
  - Added a live **Agent 输出流** view (with stage filter, auto-scroll toggle, copy button, overview live preview, and log fallback for historical sessions) in the native Web Control Panel.

## [0.2.0] - 2026-12-13

### Added

- **Official Editable Factory Presets & Managed Per-Factory Local Storage**:
  - Shipped built-in official presets (`software-dev`, `software-dev-local`, `minimal`) with editable `factory.yaml` and starter pipelines (`feature-dev`, `bugfix`, `release`).
  - First-run auto-initialization now materializes an editable managed factory under `~/.software-factory/factories/software-dev/` (overrideable via `SF_HOME`), eliminating writes into `node_modules` for global CLI installs.
  - Added `sf preset list|show`, `sf factory create|use|path`, external `--runs-dir` mount support, and explicit `--factory <id>` dispatch across CLI, SDK, MCP, and HTTP API.
- **First-Class `Project`, `Pipeline`, `SharedCapability`, & Deterministic Merge Engine**:
  - Added `ProjectConfig` (`projects/*.yaml`), `PipelineConfig` (`pipelines/*.yaml`), and `sharedCapabilities` (`providedByProject`) on `FactoryConfig`.
  - Implemented strict merge precedence (`Factory < Pipeline < Project < WorkOrder`) with security monotonicity (union-only `forbiddenPaths` and capability deny lists) and automatic `agentsGuide` context injection while preserving 100% backward compatibility with legacy `WorkOrder`s.
  - Recorded `projectId` and `pipelineId` across `RunState`, `RunReceipt`, `SessionSummary`, `events.jsonl`, and `ledger/runs.jsonl`.
- **Full CLI / SDK / MCP / HTTP / Web Control Panel Parity**:
  - Added `sf project add|list|show|remove`, `sf pipeline list|show`, and upgraded `sf init --project --pipeline`.
  - Added MCP tools (`sf_list_presets`, `sf_factory_create`, `sf_factory_use`, `sf_project_*`, `sf_pipeline_list`, `sf_workorder_create`) and resources (`sf://presets`, `sf://factories/{id}/projects`, `sf://factories/{id}/pipelines`).
  - Upgraded the zero-build Web Control Panel with a Projects / Pipelines / Shared Capabilities view, native `<dialog closedby="any">` modals for creating factories/projects/WorkOrders, and project-scoped session filtering.

## [0.1.2] - 2026-12-13

### Fixed

- Normalized `bin.sf` path and `repository.url` in `apps/software-factory/package.json`.
- Completed end-to-end GitHub Actions OIDC Trusted Publishing (`--provenance`) to npmjs.org under `@5102a/software-factory`.

## [0.1.1] - 2026-12-13

### Changed

- Published npm package scope aligned to `@5102a/software-factory` for npmjs.org Trusted Publishing (OIDC).
- Upgraded GitHub Actions workflows to Node 24 native pinned commit SHAs.

## [0.1.0] - 2026-12-13

### Added

- Open-source Personal HQ control-plane template (`AGENTS.md`, `GOALS.md`, `REGISTRY.md`, `BRIEFING_TEMPLATE.md`) with strict `.gitignore` separation for private runtime data.
- `@personal-hq/software-factory` (`apps/software-factory`) v0.1.0:
  - Core Kernel SDK (`@personal-hq/software-factory/sdk`), CLI (`sf`), MCP Server (Stdio + Streamable HTTP `/mcp`), HTTP REST + WebSocket/SSE daemon, and zero-build Web Control Panel.
  - Unified single-track transport mode (`aether-hub` via AetherDesk A2A Hub or `local-only` direct CLI) with interactive SVG A2A topology graph and structured view toggle.
  - Declarative `factory.yaml` role capability matrix, heterogeneous agent profile compilation, isolated Git worktree execution, deterministic + blind holdout + independent review gates.
- Project-level Agent Skills under `.agents/skills/`:
  - `software-factory-ops`
  - `workorder-authoring`
  - `oss-hygiene-check`
- Open-source governance suite (`LICENSE` Apache-2.0, `NOTICE`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `SUPPORT.md`, Issue/PR templates, `CODEOWNERS`, Dependabot) and GitHub Actions CI + release workflows.
