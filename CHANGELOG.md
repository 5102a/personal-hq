# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
for publishable packages such as `@5102a/software-factory`.

## [Unreleased]

Target package version `@5102a/software-factory` 0.6.0.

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
