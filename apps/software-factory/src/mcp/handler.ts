import { revisionRequest } from "../workspace/revision.js";
import { FLOW_GOALS, FlowError, isFlowGoal } from "../compositions/types.js";
import { traceError, traceIdParam, traceQuery } from "../trace/http.js";
import type { DecomposeTaskInput } from "../delivery/decompose.js";
import {
  buildGlobalOverview,
  resolveKernelException,
  type SoftwareFactoryKernel,
} from "../kernel/kernel.js";
import type {
  ExperienceKind,
  ExperienceStatus,
  ExperienceTargetType,
  OptimizationPolicy,
  ParallelFailurePolicy,
  ParallelTaskInput,
  PolicyLifecycleMode,
  ScopeOverlapPolicy,
} from "../kernel/index.js";
import { getPackageVersion } from "../kernel/registry.js";
import type { CompiledStage } from "../profiles/compiler.js";
import type { ExceptionCategory, ExceptionSeverity } from "../runtime/exceptions.js";
import type { NotificationCategory } from "../runtime/notifier.js";
import type {
  AdrAutonomyRule,
  AdrScope,
  DecisionGateConfig,
  DeterministicCheck,
  ExecutionNode,
  WorkOrder,
  PersistenceScope,
  ReasoningEffort,
  RiskLevel,
  RunStatus,
  SideEffectKind,
  TransportMode,
  WorkspaceStatus,
} from "../types.js";

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export const MCP_PROTOCOL_VERSION = "2024-11-05";

const flowScope = { factoryId: { type: "string" }, projectId: { type: "string" } };
const flowRunScope = { ...flowScope, rootRunId: { type: "string" } };

const flowTools = [
  {
    name: "sf_flow_list",
    description: "List the pinned flow definitions and references visible in a project.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["factoryId", "projectId"], properties: flowScope,
    },
  },
  {
    name: "sf_flow_preview",
    description: "Preview a pinned flow and its gaps without scheduling, acquiring locks or requesting approval.",
    inputSchema: {
      type: "object", additionalProperties: false,
      required: ["factoryId", "projectId", "ref", "goal", "requirementId"],
      properties: {
        ...flowScope,
        ref: { type: "string", description: "Pinned reference such as project/verify-only@1" },
        goal: { type: "string", enum: FLOW_GOALS,
          description: "inspect 为只读诊断（不作为准出），review 仅读取独立评审证据，develop 必须提供已登记的 specId" },
        requirementId: { type: "string" }, specId: { type: "string" },
        inputs: { type: "object", additionalProperties: { type: "string" }, description: "Non-secret input references only" },
      },
    },
  },
  {
    name: "sf_flow_get",
    description: "Read a scoped flow run, its frozen graph and attempt history.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["factoryId", "projectId", "rootRunId"], properties: flowRunScope,
    },
  },
  {
    name: "sf_flow_explain",
    description: "Explain current flow failures, waits, evidence and next steps, optionally for one node.",
    inputSchema: {
      type: "object", additionalProperties: false, required: ["factoryId", "projectId", "rootRunId"],
      properties: { ...flowRunScope, nodePath: { type: "string" } },
    },
  },
] as const;

export const MCP_TOOLS = [
  {
    name: "sf_list_presets",
    description: "List built-in official Software Factory presets available for creating new managed factories.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "sf_get_agent_pool",
    description: "Read the global shared Agent Pool (~/.software-factory/agents.yaml) reused across all managed factories.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "sf_list_factories",
    description: "List all registered Software Factories with storage mode, preset, project/pipeline/provider/role counts, and session stats.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "sf_factory_create",
    description: "Create a new editable local managed Software Factory under ~/.software-factory/factories/<id>/ from an official preset.",
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Factory slug id (e.g. personal-dev)." },
        name: { type: "string" },
        description: { type: "string" },
        preset: { type: "string", enum: ["software-dev", "software-dev-local", "minimal"] },
        transportMode: { type: "string", enum: ["aether-hub", "local-only"] },
        tags: { type: "array", items: { type: "string" } },
        setDefault: { type: "boolean" },
      },
    },
  },
  {
    name: "sf_factory_use",
    description: "Set the default Software Factory ID used when dispatching work without an explicit factoryId.",
    inputSchema: {
      type: "object",
      required: ["factoryId"],
      properties: {
        factoryId: { type: "string" },
      },
    },
  },
  {
    name: "sf_register_factory",
    description: "Register an external declarative factory.yaml into the Software Factory registry.",
    inputSchema: {
      type: "object",
      required: ["configPath"],
      properties: {
        id: { type: "string", description: "Optional factory slug id." },
        configPath: { type: "string", description: "Path to factory.yaml." },
        name: { type: "string" },
        specsDir: { type: "string" },
        projectsDir: { type: "string" },
        pipelinesDir: { type: "string" },
        runsDir: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        setDefault: { type: "boolean" },
      },
    },
  },
  {
    name: "sf_project_list",
    description: "List all projects registered inside a Software Factory.",
    inputSchema: {
      type: "object",
      properties: {
        factoryId: { type: "string", description: "Factory ID (defaults to default factory)." },
      },
    },
  },
  {
    name: "sf_project_get",
    description: "Get full ProjectConfig and raw YAML for a registered project.",
    inputSchema: {
      type: "object",
      required: ["projectId"],
      properties: {
        factoryId: { type: "string" },
        projectId: { type: "string" },
      },
    },
  },
  {
    name: "sf_project_upsert",
    description: "Register or update a Project inside a Software Factory's projects/ directory.",
    inputSchema: {
      type: "object",
      required: ["id", "repo"],
      properties: {
        factoryId: { type: "string" },
        id: { type: "string" },
        name: { type: "string" },
        description: { type: "string" },
        repo: { type: "string" },
        baseBranch: { type: "string" },
        branchPrefix: { type: "string" },
        agentsGuide: { type: "string" },
        repositoryUrl: { type: "string" },
        defaultPipeline: { type: "string" },
        riskLevel: { type: "string", enum: ["green", "yellow", "red"] },
        allowedPaths: { type: "array", items: { type: "string" } },
        forbiddenPaths: { type: "array", items: { type: "string" } },
        testCommand: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    name: "sf_project_remove",
    description: "Remove a ProjectConfig from a Software Factory.",
    inputSchema: {
      type: "object",
      required: ["projectId"],
      properties: {
        factoryId: { type: "string" },
        projectId: { type: "string" },
      },
    },
  },
  {
    name: "sf_pipeline_list",
    description: "List all reusable Pipelines available inside a Software Factory.",
    inputSchema: {
      type: "object",
      properties: {
        factoryId: { type: "string" },
      },
    },
  },
  ...flowTools,
  {
    name: "sf_workorder_create",
    description: "Create a declarative WorkOrder YAML inside a factory's specs/ directory (optionally referencing a project and pipeline).",
    inputSchema: {
      type: "object",
      required: ["id", "goal"],
      properties: {
        factoryId: { type: "string" },
        id: { type: "string" },
        title: { type: "string" },
        requirementId: { type: "string" },
        execution: {
          type: "object", required: ["mode"], additionalProperties: false,
          properties: { mode: { type: "string", enum: ["managed", "native", "auto"] } },
        },
        executionNodes: { type: "array", items: { type: "object" } },
        visualAcceptance: { type: "object", required: ["required"], additionalProperties: false,
          properties: { required: { const: true }, states: { type: "array", items: { type: "string" } } } },
        project: { type: "string" },
        pipeline: { type: "string" },
        reasoningEffort: {
          type: "string",
          enum: ["none", "low", "medium", "high", "xhigh", "max", "auto"],
        },
        repo: { type: "string" },
        riskLevel: { type: "string", enum: ["green", "yellow", "red"] },
        goal: { type: "string" },
        requirements: { type: "array", items: { type: "string" } },
        nonGoals: { type: "array", items: { type: "string" } },
        allowedPaths: { type: "array", items: { type: "string" } },
        forbiddenPaths: { type: "array", items: { type: "string" } },
        testCommand: { type: "string" },
        overwrite: { type: "boolean" },
      },
    },
  },
  {
    name: "sf_get_factory_config",
    description: "Get sanitized structured configuration, resolved roles, and raw YAML for a factory.",
    inputSchema: {
      type: "object",
      properties: {
        factoryId: { type: "string", description: "Factory ID (defaults to default factory)." },
      },
    },
  },
  {
    name: "sf_list_specs",
    description: "List WorkOrder spec manifests under a factory's specs directory.",
    inputSchema: {
      type: "object",
      properties: {
        factoryId: { type: "string" },
      },
    },
  },
  {
    name: "sf_validate_spec",
    description: "Validate a WorkOrder YAML/JSON spec against a factory's providers and roles.",
    inputSchema: {
      type: "object",
      required: ["specPath"],
      properties: {
        factoryId: { type: "string" },
        specPath: { type: "string" },
      },
    },
  },
  {
    name: "sf_discover_agents",
    description: "Inspect local CLI providers, configured roles, and live AetherDesk cross-device A2A agents.",
    inputSchema: {
      type: "object",
      properties: {
        factoryId: { type: "string" },
        probeRemote: { type: "boolean", description: "Actively trigger peer discovery on AetherDesk Hub." },
      },
    },
  },
  {
    name: "sf_compile_role",
    description: "Compile a canonical factory role into native CLI arguments or A2A metadata for agy/codex/claude/aether-a2a.",
    inputSchema: {
      type: "object",
      required: ["roleName"],
      properties: {
        factoryId: { type: "string" },
        roleName: { type: "string" },
        target: { type: "string", enum: ["agy", "codex", "claude", "aether-a2a"] },
        stage: { type: "string", enum: ["plan", "build", "review"] },
        model: { type: "string" },
        reasoningEffort: {
          type: "string",
          enum: ["none", "low", "medium", "high", "xhigh", "max", "auto"],
        },
      },
    },
  },
  {
    name: "sf_verify_revision",
    description: "Verify two full commit SHAs without build, repair or commit. Never substitute sf_start_session. Yellow approval is separate.",
    inputSchema: {
      type: "object", required: ["specPath", "baseSha", "headSha"], additionalProperties: false,
      properties: {
        specPath: { type: "string" }, factoryId: { type: "string" }, projectId: { type: "string" },
        baseSha: { type: "string" }, headSha: { type: "string" }, unitId: { type: "string" },
        previousRunId: { type: "string" }, wait: { type: "boolean" },
      },
    },
  },
  {
    name: "sf_start_session",
    description: "Start a Software Factory pipeline session for a WorkOrder (non-blocking by default, returns sessionId immediately).",
    inputSchema: {
      type: "object",
      required: ["specPath"],
      properties: {
        factoryId: { type: "string" },
        previousRunId: { type: "string" },
        specPath: { type: "string" },
        mode: { type: "string", enum: ["run", "plan"] },
        approve: { type: "boolean" },
        reasoningEffort: {
          type: "string",
          enum: ["none", "low", "medium", "high", "xhigh", "max", "auto"],
        },
        wait: { type: "boolean", description: "Default false (async). Set true only for fast mock/plan runs." },
      },
    },
  },
  {
    name: "sf_list_traces",
    description: "List sanitized run traces in one factory, optionally filtered by project.",
    inputSchema: {
      type: "object", required: ["factoryId"], additionalProperties: false,
      properties: {
        factoryId: { type: "string" }, projectId: { type: "string" },
        q: { type: "string" }, status: { type: "string" }, from: { type: "string" }, to: { type: "string" },
        offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1 },
      },
    },
  },
  ...(["sf_get_trace", "sf_replay_trace"] as const).map(name => ({
    name,
    description: name === "sf_get_trace"
      ? "Read sanitized trace events, coverage and current projection."
      : "Inspect a historical trace prefix without executing tools or approvals.",
    inputSchema: {
      type: "object", required: ["factoryId", "runId"], additionalProperties: false,
      properties: {
        factoryId: { type: "string" }, projectId: { type: "string" }, runId: { type: "string" },
        afterSeq: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1 },
        ...(name === "sf_replay_trace" && { atSeq: { type: "integer", minimum: 0 } }),
      },
    },
  })),
  {
    name: "sf_trace_compare",
    description: "Compare two runs across aligned spans, route/model deltas, first divergence, check diffs, and honest timing/cost deltas.",
    inputSchema: {
      type: "object",
      required: ["factoryId", "runIdA", "runIdB"],
      additionalProperties: false,
      properties: {
        factoryId: { type: "string" },
        projectId: { type: "string" },
        runIdA: { type: "string" },
        runIdB: { type: "string" },
      },
    },
  },
  {
    name: "sf_trace_diagnose",
    description: "Run automated fault diagnosis on a trace: first failure span, retry/fallback chain, blast radius, failure mode, and remediation hints.",
    inputSchema: {
      type: "object",
      required: ["factoryId", "runId"],
      additionalProperties: false,
      properties: {
        factoryId: { type: "string" },
        projectId: { type: "string" },
        runId: { type: "string" },
      },
    },
  },
  {
    name: "sf_trace_critical_path",
    description: "Analyze active execution vs waiting time, critical path spans, bottleneck spans, and slowest nodes/stages for a run.",
    inputSchema: {
      type: "object",
      required: ["factoryId", "runId"],
      additionalProperties: false,
      properties: {
        factoryId: { type: "string" },
        projectId: { type: "string" },
        runId: { type: "string" },
        topN: { type: "integer", minimum: 1 },
      },
    },
  },
  {
    name: "sf_trace_cost_coverage",
    description: "Summarize known token/cost accounting (explicitly tracking unreported runs) and adapter tool-span coverage.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        factoryId: { type: "string" },
        projectId: { type: "string" },
        requirementId: { type: "string" },
        q: { type: "string" },
        status: { type: "string" },
        from: { type: "string" },
        to: { type: "string" },
        limit: { type: "integer", minimum: 1 },
      },
    },
  },
  {
    name: "sf_list_sessions",
    description: "List historical and active sessions across all factories or filtered by factoryId / projectId / status.",
    inputSchema: {
      type: "object",
      properties: {
        factoryId: { type: "string" },
        projectId: { type: "string" },
        status: { type: "string" },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "sf_get_session",
    description: "Get full session details including stage state, plan, checks, independent review, events, logs, and receipt.",
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string" },
        factoryId: { type: "string" },
      },
    },
  },
  {
    name: "sf_get_session_events",
    description: "Get incremental session events after a given sequence number.",
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string" },
        factoryId: { type: "string" },
        afterSeq: { type: "number" },
      },
    },
  },
  {
    name: "sf_reconcile_run",
    description: "Inspect a lost run. Applying requires explicit dryRun=false and the same snapshot digest. Never retries a dispatched operation.",
    inputSchema: {
      type: "object", required: ["sessionId", "factoryId"],
      properties: {
        sessionId: { type: "string" }, factoryId: { type: "string" }, dryRun: { type: "boolean" },
        expectedSnapshot: { type: "string" },
      },
    },
  },
  {
    name: "sf_resume_session",
    description: "Resume a waiting session after checking inputs and explicit approval.",
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string" },
        factoryId: { type: "string" },
        approvalId: { type: "string" },
        grantRef: { type: "string", description: "Opaque reference issued by the trusted local host for this exact wait." },
        continuePlan: { type: "boolean", description: "Request execution of a preview. Green can start immediately, yellow still waits." },
        comparedRunId: { type: "string", description: "The later local pass explicitly compared before acting on an older yellow wait." },
        expectedReceiptDigest: { type: "string" },
        approve: { type: "boolean" },
        reasoningEffort: {
          type: "string",
          enum: ["none", "low", "medium", "high", "xhigh", "max", "auto"],
        },
        wait: { type: "boolean" },
      },
    },
  },
  {
    name: "sf_cancel_session",
    description: "Cancel a running or paused session.",
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string" },
        factoryId: { type: "string" },
      },
    },
  },
  {
    name: "sf_scope_get",
    description: "Inspect one of the 5 persistence scopes (global, factory, project, pipeline, role): memory, context, state, and recent ledger.",
    inputSchema: {
      type: "object",
      required: ["scope"],
      properties: {
        scope: { type: "string", enum: ["global", "factory", "project", "pipeline", "role"] },
        id: { type: "string", description: "Entity id for project/pipeline/role scopes." },
        factoryId: { type: "string" },
      },
    },
  },
  {
    name: "sf_scope_update_memory",
    description: "Replace or append durable Markdown memory for any of the 5 persistence scopes.",
    inputSchema: {
      type: "object",
      required: ["scope", "markdown"],
      properties: {
        scope: { type: "string", enum: ["global", "factory", "project", "pipeline", "role"] },
        id: { type: "string" },
        factoryId: { type: "string" },
        markdown: { type: "string" },
        append: { type: "boolean" },
      },
    },
  },
  {
    name: "sf_adr_list",
    description: "List or recall Architecture & Decision Records (ADRs) across global, factory, and project scopes.",
    inputSchema: {
      type: "object",
      properties: {
        factoryId: { type: "string" },
        projectId: { type: "string" },
        scope: { type: "string", enum: ["global", "factory", "project"] },
        queryText: { type: "string" },
        includeInactive: { type: "boolean" },
      },
    },
  },
  {
    name: "sf_adr_record",
    description: "Record a durable user decision preference / ADR that feeds future fast decisions and Agent auto-mode context.",
    inputSchema: {
      type: "object",
      required: ["scope", "title", "trigger", "decision"],
      properties: {
        scope: { type: "string", enum: ["global", "factory", "project"] },
        factoryId: { type: "string" },
        projectId: { type: "string" },
        title: { type: "string" },
        category: { type: "string" },
        trigger: { type: "string" },
        decision: { type: "string" },
        rationale: { type: "string" },
        autonomyRule: { type: "string", enum: ["auto_allow", "auto_deny", "ask_human", "escalate_human"] },
        supersedesId: { type: "string" },
      },
    },
  },
  {
    name: "sf_decide",
    description: "Run a stateless composable fast DecisionGate (no heavy CLI Agent launched) using configured DecisionUnits and recalled ADRs.",
    inputSchema: {
      type: "object",
      required: ["state"],
      properties: {
        factoryId: { type: "string" },
        projectId: { type: "string" },
        gateId: { type: "string" },
        gate: { type: "object", description: "Inline DecisionGateConfig when gateId is omitted." },
        state: { type: "string" },
      },
    },
  },
  {
    name: "sf_project_promote",
    description: "Promote an attached project into factory-native mode by creating <repo>/.software-factory/.",
    inputSchema: {
      type: "object",
      required: ["projectId"],
      properties: {
        factoryId: { type: "string" },
        projectId: { type: "string" },
      },
    },
  },
  {
    name: "sf_workspace_list",
    description: "List tracked Git worktrees across a factory, optionally filtered by project, role, or status.",
    inputSchema: {
      type: "object",
      properties: {
        factoryId: { type: "string" },
        projectId: { type: "string" },
        roleId: { type: "string" },
        status: { type: "string", enum: ["active", "awaiting_merge", "merged", "archived", "pruned"] },
      },
    },
  },
  {
    name: "sf_workspace_prune",
    description: "Prune non-active (or explicitly specified) Git worktrees registered in workspaces.json.",
    inputSchema: {
      type: "object",
      properties: {
        factoryId: { type: "string" },
        projectId: { type: "string" },
        roleId: { type: "string" },
        includeActive: { type: "boolean" },
        deleteBranch: { type: "boolean" },
      },
    },
  },
  {
    name: "sf_artifact_list",
    description: "List recorded side-effect artifacts (worktrees, diffs, logs, decision audits) across a factory.",
    inputSchema: {
      type: "object",
      properties: {
        factoryId: { type: "string" },
        runId: { type: "string" },
        projectId: { type: "string" },
        roleId: { type: "string" },
        kind: { type: "string" },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "sf_daemon_status",
    description: "Read-only inspection of the local Software Factory daemon status (PID, lock state, health endpoint, and version coherence).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        includeCoherence: { type: "boolean", description: "Include multi-end version coherence inspection (default true)." },
        probeRemotePeers: { type: "boolean", description: "Probe remote AetherDesk peers (default false)." },
      },
    },
  },
  {
    name: "sf_version_check",
    description: "Read-only multi-end version coherence check across local package, running daemon, web static assets, global sf CLI, and remote AetherDesk peers.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        probeRemotePeers: { type: "boolean", description: "Probe remote AetherDesk peers via AetherHubClient (default true)." },
      },
    },
  },
  {
    name: "sf_global_overview",
    description: "Read aggregated global control-plane overview across factories, sessions, pool breakers, scheduler, watchdog alerts, open exceptions, unread notifications, and optional peers.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        probeRemotePeers: { type: "boolean", description: "Probe remote AetherDesk peers (default false)." },
      },
    },
  },
  {
    name: "sf_pool_status",
    description: "Inspect global runtime agent pool circuit breakers and active concurrency leases.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "sf_pool_reset_breaker",
    description: "Manually reset a circuit breaker key in the global runtime pool back to closed.",
    inputSchema: {
      type: "object",
      required: ["key"],
      additionalProperties: false,
      properties: {
        key: { type: "string", description: "Canonical provider or provider::model key." },
      },
    },
  },
  {
    name: "sf_scheduler_status",
    description: "Inspect AutonomousScheduler lock, running state, tick counts, and active factories.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "sf_scheduler_tick",
    description: "Trigger a single AutonomousScheduler evaluation tick across waiting_inputs and queued green WorkOrders.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        waitForInFlight: { type: "boolean" },
      },
    },
  },
  {
    name: "sf_exceptions_list",
    description: "List prioritized exception items from ExceptionCenter across enabled factories, pool breakers, and watchdog alerts.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        factoryId: { type: "string" },
        projectId: { type: "string" },
        requirementId: { type: "string" },
        specId: { type: "string" },
        runId: { type: "string" },
        category: {
          type: "string",
          enum: [
            "approval_required",
            "needs_reconciliation",
            "watchdog_stall",
            "circuit_open",
            "run_failed",
            "blocked_wait",
          ],
        },
        severity: { type: "string", enum: ["critical", "warning", "info"] },
        includeResolved: { type: "boolean" },
        acknowledged: { type: "boolean" },
      },
    },
  },
  {
    name: "sf_exception_resolve",
    description: "Acknowledge or resolve an exception item in ExceptionCenter (never bypasses human approval gates).",
    inputSchema: {
      type: "object",
      required: ["id", "action"],
      additionalProperties: false,
      properties: {
        id: { type: "string" },
        action: { type: "string" },
        note: { type: "string" },
        replanHint: { type: "string" },
      },
    },
  },
  {
    name: "sf_notifications_list",
    description: "List low-noise QuietNotifier notifications (human intervention, critical failures, delivery completions).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        unreadOnly: { type: "boolean" },
        limit: { type: "number" },
        category: {
          type: "string",
          enum: ["human_intervention_required", "critical_failure", "delivery_completed"],
        },
        factoryId: { type: "string" },
      },
    },
  },
  {
    name: "sf_requirement_decompose",
    description: "Decompose a requirement into risk-gated WorkOrders (auto-enqueuing green tasks and holding yellow/red candidates for approval).",
    inputSchema: {
      type: "object",
      required: ["projectId", "requirementId"],
      additionalProperties: false,
      properties: {
        factoryId: { type: "string" },
        projectId: { type: "string" },
        requirementId: { type: "string" },
        riskLevel: { type: "string", enum: ["green", "yellow", "red"] },
        tasks: { type: "array", items: { type: "object" } },
        autoEnqueue: { type: "boolean" },
        overwrite: { type: "boolean" },
      },
    },
  },
  {
    name: "sf_parallel_plan",
    description: "Create and persist a parallel task DAG plan after validating acyclicity and detecting/resolving static write-scope overlaps.",
    inputSchema: {
      type: "object",
      required: ["projectId", "requirementId", "nodes"],
      additionalProperties: false,
      properties: {
        factoryId: { type: "string" },
        planId: { type: "string" },
        projectId: { type: "string" },
        requirementId: { type: "string" },
        repoPath: { type: "string" },
        baseSha: { type: "string" },
        integrationBranch: { type: "string" },
        failurePolicy: { type: "string", enum: ["isolate", "fail_fast"] },
        overlapPolicy: { type: "string", enum: ["auto_serialize", "shared_lock"] },
        nodes: { type: "array", items: { type: "object" } },
      },
    },
  },
  {
    name: "sf_parallel_list",
    description: "List persisted parallel DAG plans across factories or filtered by factoryId / projectId.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        factoryId: { type: "string" },
        projectId: { type: "string" },
      },
    },
  },
  {
    name: "sf_parallel_status",
    description: "Inspect the current state, task statuses, critical path, conflict record, and integration receipt of a parallel plan.",
    inputSchema: {
      type: "object",
      required: ["planId"],
      additionalProperties: false,
      properties: {
        factoryId: { type: "string" },
        planId: { type: "string" },
      },
    },
  },
  {
    name: "sf_parallel_integrate",
    description: "Integrate passed parallel child branches into an isolated sf/integrate/... worktree and run post-integration QA (escalating high-risk conflicts to humans without auto-merging).",
    inputSchema: {
      type: "object",
      required: ["planId"],
      additionalProperties: false,
      properties: {
        factoryId: { type: "string" },
        planId: { type: "string" },
        branchPrefix: { type: "string" },
        prepareFresh: { type: "boolean" },
        forbiddenPaths: { type: "array", items: { type: "string" } },
        highRiskPaths: { type: "array", items: { type: "string" } },
        mechanicalFileThreshold: { type: "number" },
        deterministicChecks: { type: "array", items: { type: "object" } },
      },
    },
  },
  {
    name: "sf_parallel_rollback",
    description: "Selectively roll back a failed parallel branch and its transitive dependents while preserving passed sibling branches and worktrees.",
    inputSchema: {
      type: "object",
      required: ["planId", "failedTaskId"],
      additionalProperties: false,
      properties: {
        factoryId: { type: "string" },
        planId: { type: "string" },
        failedTaskId: { type: "string" },
        preserveWorktrees: { type: "boolean" },
      },
    },
  },
  {
    name: "sf_opt_readiness",
    description: "Evaluate Cold-Start Data Readiness Gate across verified non-synthetic historical traces.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        factoryId: { type: "string" },
        projectId: { type: "string" },
        limit: { type: "number" },
        minSamplesPerBucket: { type: "number" },
        minTotalValidSamples: { type: "number" },
        minCoverageRate: { type: "number" },
      },
    },
  },
  {
    name: "sf_opt_profiles",
    description: "Read or refresh per-(provider, model, role, taskType) capability profiles with P50/P95 latency and honest cost accounting.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        factoryId: { type: "string" },
        projectId: { type: "string" },
        limit: { type: "number" },
        refresh: { type: "boolean" },
        excludeSynthetic: { type: "boolean" },
        excludeIncomplete: { type: "boolean" },
      },
    },
  },
  {
    name: "sf_opt_evaluate",
    description: "Run offline policy replay simulation comparing candidate policy against static baseline.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        policyId: { type: "string" },
        candidatePolicy: { type: "object" },
        baselinePolicy: { type: "object" },
        factoryId: { type: "string" },
        projectId: { type: "string" },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "sf_opt_policy_mode",
    description: "Switch an optimization policy lifecycle mode (disabled, shadow, active, rolled_back). Enforces data readiness and explicit confirm=true for active.",
    inputSchema: {
      type: "object",
      required: ["policyId", "mode"],
      additionalProperties: false,
      properties: {
        policyId: { type: "string" },
        mode: { type: "string", enum: ["disabled", "shadow", "active", "rolled_back"] },
        confirm: { type: "boolean" },
        factoryId: { type: "string" },
        projectId: { type: "string" },
        policy: { type: "object" },
      },
    },
  },
  {
    name: "sf_opt_experience_list",
    description: "List governed ExperienceStore candidates (or extract new pending_review candidates from verified traces).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        status: { type: "string", enum: ["pending_review", "approved", "rejected", "rolled_back"] },
        kind: { type: "string", enum: ["lesson", "anti_pattern"] },
        factoryId: { type: "string" },
        projectId: { type: "string" },
        roleId: { type: "string" },
        extract: { type: "boolean" },
        minSuccessRepeats: { type: "number" },
      },
    },
  },
  {
    name: "sf_opt_experience_decide",
    description: "Approve, reject, or roll back a governed ExperienceStore candidate.",
    inputSchema: {
      type: "object",
      required: ["id", "decision"],
      additionalProperties: false,
      properties: {
        id: { type: "string" },
        decision: { type: "string", enum: ["approve", "reject", "rollback"] },
        reason: { type: "string" },
        targetType: { type: "string", enum: ["memory", "adr"] },
        scope: { type: "string", enum: ["global", "factory", "project", "pipeline", "role"] },
        scopeId: { type: "string" },
        adrTitle: { type: "string" },
        category: { type: "string" },
        factoryId: { type: "string" },
        projectId: { type: "string" },
      },
    },
  },
  {
    name: "sf_opt_calibrate",
    description: "Compute System One decision gate calibration metrics (FPR, FNR, confidence buckets, recommended minConfidence).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        factoryId: { type: "string" },
        projectId: { type: "string" },
        limit: { type: "number" },
        currentMinConfidence: { type: "number" },
      },
    },
  },
  {
    name: "sf_opt_workflow_advice",
    description: "Analyze Trace critical paths and rework metrics to produce workflow optimization advice (never auto-activates workflows).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        factoryId: { type: "string" },
        projectId: { type: "string" },
        pipelineId: { type: "string" },
        topN: { type: "number" },
      },
    },
  },
] as const;

function textResult(data: unknown) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(data, null, 2),
      },
    ],
    structuredContent: data,
  };
}

export async function handleMcpJsonRpc(
  kernel: SoftwareFactoryKernel,
  req: JsonRpcRequest
): Promise<JsonRpcResponse | null> {
  const id = req.id ?? null;

  // Notifications have no id and expect no response
  if (req.method === "notifications/initialized" || (req.id === undefined && req.method.startsWith("notifications/"))) {
    return null;
  }

  try {
    switch (req.method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: {
              name: "software-factory",
              version: getPackageVersion(),
            },
          },
        };

      case "ping":
        return { jsonrpc: "2.0", id, result: {} };

      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };

      case "tools/call": {
        const params = req.params ?? {};
        const name = String(params.name ?? "");
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        const out = await callMcpTool(kernel, name, args);
        return { jsonrpc: "2.0", id, result: out };
      }

      case "resources/list": {
        const factories = kernel.factories.list();
        const sessions = kernel.sessions.list({ limit: 20 });
        const resources = [
          {
            uri: "sf://presets",
            name: "Official Built-in Software Factory Presets",
            mimeType: "application/json",
          },
          {
            uri: "sf://agent-pool",
            name: "Global Shared Agent Pool (agents.yaml)",
            mimeType: "application/json",
          },
          {
            uri: "sf://factories",
            name: "All Registered Software Factories",
            mimeType: "application/json",
          },
          ...factories.flatMap((f) => [
            {
              uri: `sf://factories/${encodeURIComponent(f.id)}/config`,
              name: `Factory Config: ${f.name}`,
              mimeType: "application/json",
            },
            {
              uri: `sf://factories/${encodeURIComponent(f.id)}/projects`,
              name: `Factory Projects: ${f.name}`,
              mimeType: "application/json",
            },
            {
              uri: `sf://factories/${encodeURIComponent(f.id)}/pipelines`,
              name: `Factory Pipelines: ${f.name}`,
              mimeType: "application/json",
            },
          ]),
          ...sessions.map((s) => ({
            uri: `sf://sessions/${encodeURIComponent(s.sessionId)}`,
            name: `Session ${s.sessionId} (${s.status})`,
            mimeType: "application/json",
          })),
        ];
        return { jsonrpc: "2.0", id, result: { resources } };
      }

      case "resources/read": {
        const uri = String(req.params?.uri ?? "");
        const data = await readMcpResource(kernel, uri);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            contents: [
              {
                uri,
                mimeType: "application/json",
                text: JSON.stringify(data, null, 2),
              },
            ],
          },
        };
      }

      default:
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        };
    }
  } catch (err) {
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32000,
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

async function callMcpTool(
  kernel: SoftwareFactoryKernel,
  name: string,
  args: Record<string, unknown>
) {
  const str = (k: string) => (typeof args[k] === "string" && args[k].trim() ? String(args[k]) : undefined);
  const bool = (k: string) => (typeof args[k] === "boolean" ? (args[k] as boolean) : undefined);
  const num = (k: string) => (typeof args[k] === "number" ? (args[k] as number) : undefined);

  const strArr = (k: string) =>
    Array.isArray(args[k]) ? (args[k] as unknown[]).map(String) : undefined;

  switch (name) {
    case "sf_list_presets":
      return textResult({ presets: kernel.presets.list() });
    case "sf_get_agent_pool":
      return textResult(kernel.agentPool.get());
    case "sf_list_factories":
      return textResult({
        defaultFactoryId: kernel.factories.getDefaultId() ?? null,
        factories: kernel.factories.list(),
      });
    case "sf_factory_create":
      return textResult(
        kernel.factories.create({
          id: String(args.id ?? ""),
          name: str("name"),
          description: str("description"),
          preset: str("preset"),
          transportMode: str("transportMode") as TransportMode | undefined,
          tags: strArr("tags"),
          setDefault: bool("setDefault"),
        })
      );
    case "sf_factory_use":
      return textResult(kernel.factories.setDefault(String(args.factoryId ?? "")));
    case "sf_register_factory":
      return textResult(
        kernel.factories.register({
          id: str("id"),
          configPath: String(args.configPath ?? ""),
          name: str("name"),
          specsDir: str("specsDir"),
          projectsDir: str("projectsDir"),
          pipelinesDir: str("pipelinesDir"),
          runsDir: str("runsDir"),
          tags: strArr("tags"),
          setDefault: bool("setDefault"),
        })
      );
    case "sf_project_list":
      return textResult({
        factoryId: str("factoryId") ?? kernel.factories.getDefaultId() ?? null,
        projects: kernel.projects.list(str("factoryId")),
      });
    case "sf_project_get":
      return textResult(kernel.projects.get(String(args.projectId ?? ""), str("factoryId")));
    case "sf_project_upsert": {
      const testCmd = str("testCommand");
      return textResult(
        kernel.projects.upsert(
          {
            id: String(args.id ?? ""),
            name: str("name"),
            description: str("description"),
            repo: String(args.repo ?? ""),
            baseBranch: str("baseBranch"),
            branchPrefix: str("branchPrefix"),
            agentsGuide: str("agentsGuide"),
            repositoryUrl: str("repositoryUrl"),
            defaultPipeline: str("defaultPipeline"),
            riskLevel: str("riskLevel") as RiskLevel | undefined,
            allowedPaths: strArr("allowedPaths"),
            forbiddenPaths: strArr("forbiddenPaths"),
            deterministicChecks: testCmd
              ? [{ name: "tests", command: testCmd, timeoutSec: 120 }]
              : undefined,
            tags: strArr("tags"),
          },
          str("factoryId")
        )
      );
    }
    case "sf_project_remove":
      return textResult({
        projectId: String(args.projectId ?? ""),
        removed: kernel.projects.remove(String(args.projectId ?? ""), str("factoryId")),
      });
    case "sf_pipeline_list":
      return textResult({
        factoryId: str("factoryId") ?? kernel.factories.getDefaultId() ?? null,
        pipelines: kernel.pipelines.list(str("factoryId")),
      });
    case "sf_flow_list":
    case "sf_flow_preview":
    case "sf_flow_get":
    case "sf_flow_explain": {
      const schema = flowTools.find(tool => tool.name === name)!.inputSchema;
      if (typeof args !== "object" || Array.isArray(args) ||
          schema.required.some(key => !Object.hasOwn(args, key) || !str(key)) ||
          Object.keys(args).some(key => !Object.hasOwn(schema.properties, key) || (key !== "inputs" && !str(key)))) {
        throw new Error("Invalid flow arguments");
      }
      const { goal, inputs } = args;
      const scope = { factoryId: str("factoryId")!, projectId: str("projectId")! };
      try {
        const service = kernel.compositions;
        if (name === "sf_flow_list") return textResult({ flows: await service.list(scope) });
        if (name === "sf_flow_preview") {
          if ((goal === "develop" && !str("specId")) ||
              !isFlowGoal(goal) ||
              (inputs !== undefined && (!inputs || typeof inputs !== "object" || Array.isArray(inputs) ||
                Object.values(inputs).some(value => typeof value !== "string")))) {
            throw new FlowError("INVALID_REQUEST", "Invalid flow goal or inputs.");
          }
          return textResult(await service.preview({
            ...scope, ref: str("ref")!, goal, requirementId: str("requirementId")!, specId: str("specId"),
            inputs: inputs as Record<string, string> | undefined,
          }));
        }
        const run = { ...scope, rootRunId: str("rootRunId")! };
        if (name === "sf_flow_get") return textResult(await service.getRun(run));
        return textResult(await service.explain({ ...run, nodePath: str("nodePath") }));
      } catch (err) {
        throw new Error(err instanceof FlowError ? err.code + ": " + err.message : "Unable to process flow request");
      }
    }
    case "sf_workorder_create":
      return textResult(
        kernel.factories.createSpec(str("factoryId"), {
          id: String(args.id ?? ""),
          title: str("title"),
          requirementId: str("requirementId"),
          execution: args.execution as WorkOrder["execution"],
          executionNodes: args.executionNodes as ExecutionNode[] | undefined,
          visualAcceptance: args.visualAcceptance as import("../delivery/visual.js").VisualOrder | undefined,
          project: str("project"),
          pipeline: str("pipeline"),
          reasoningEffort: str("reasoningEffort") as ReasoningEffort | undefined,
          repo: str("repo"),
          riskLevel: str("riskLevel") as RiskLevel | undefined,
          goal: str("goal"),
          requirements: strArr("requirements"),
          nonGoals: strArr("nonGoals"),
          allowedPaths: strArr("allowedPaths"),
          forbiddenPaths: strArr("forbiddenPaths"),
          testCommand: str("testCommand"),
          overwrite: bool("overwrite"),
        })
      );
    case "sf_get_factory_config":
      return textResult(kernel.factories.getConfig(str("factoryId")));
    case "sf_list_specs":
      return textResult({ specs: kernel.factories.listSpecs(str("factoryId")) });
    case "sf_validate_spec":
      return textResult(kernel.factories.validateSpec(str("factoryId"), String(args.specPath ?? "")));
    case "sf_discover_agents":
      return textResult(
        await kernel.factories.discoverAgents(str("factoryId"), {
          probeRemote: bool("probeRemote") ?? false,
        })
      );
    case "sf_compile_role":
      return textResult(
        kernel.factories.compileRole(str("factoryId"), String(args.roleName ?? ""), {
          target: str("target"),
          stage: str("stage") as CompiledStage | undefined,
          model: str("model"),
          reasoningEffort: str("reasoningEffort") as ReasoningEffort | undefined,
        })
      );
    case "sf_verify_revision":
      if ("approve" in args || "mode" in args) throw new Error("Separate admission required");
      return textResult(await kernel.sessions.verifyRevision({
        ...revisionRequest(args), specPath: str("specPath") ?? "", factoryId: str("factoryId"),
        previousRunId: args.previousRunId === undefined ? undefined : traceIdParam(args.previousRunId),
        wait: bool("wait") ?? false,
      }));
    case "sf_start_session":
      if ((args.mode !== undefined && args.mode !== "plan" && args.mode !== "run") ||
          "revision" in args || "baseSha" in args || "headSha" in args) throw new Error("Use sf_verify_revision");
      return textResult(
        await kernel.sessions.start({
          factoryId: str("factoryId"),
          previousRunId: args.previousRunId === undefined ? undefined : traceIdParam(args.previousRunId),
          specPath: String(args.specPath ?? ""),
          mode: str("mode") as "run" | "plan" | undefined,
          approve: bool("approve"),
          reasoningEffort: str("reasoningEffort") as ReasoningEffort | undefined,
          wait: bool("wait") ?? false,
        })
      );
    case "sf_list_traces":
    case "sf_get_trace":
    case "sf_replay_trace": {
      const { factoryId, runId, ...filters } = args;
      const op = name === "sf_list_traces" ? "list" : name === "sf_get_trace" ? "get" : "replay";
      try {
        const query = traceQuery(op, factoryId, filters, false);
        if (op === "list") {
          if (runId !== undefined) throw new Error("Invalid trace filter");
          return textResult({ traces: kernel.traces.list(query) });
        }
        return textResult(kernel.traces[op](traceIdParam(runId), query));
      } catch (err) {
        throw new Error(traceError(err));
      }
    }
    case "sf_trace_compare": {
      try {
        const factoryId = traceIdParam(args.factoryId);
        const runIdA = traceIdParam(args.runIdA ?? args.runA);
        const runIdB = traceIdParam(args.runIdB ?? args.runB);
        const projectId = args.projectId !== undefined ? traceIdParam(args.projectId) : undefined;
        return textResult(kernel.traces.compare(runIdA, runIdB, { factoryId, projectId }));
      } catch (err) {
        throw new Error(traceError(err));
      }
    }
    case "sf_trace_diagnose": {
      try {
        const factoryId = traceIdParam(args.factoryId);
        const runId = traceIdParam(args.runId);
        const projectId = args.projectId !== undefined ? traceIdParam(args.projectId) : undefined;
        return textResult(kernel.traces.diagnose(runId, { factoryId, projectId }));
      } catch (err) {
        throw new Error(traceError(err));
      }
    }
    case "sf_trace_critical_path": {
      try {
        const factoryId = traceIdParam(args.factoryId);
        const runId = traceIdParam(args.runId);
        const projectId = args.projectId !== undefined ? traceIdParam(args.projectId) : undefined;
        const topN = num("topN");
        if (args.topN !== undefined && (topN === undefined || !Number.isSafeInteger(topN) || topN < 1)) {
          throw new Error("Invalid trace topN");
        }
        return textResult(kernel.traces.criticalPath(runId, { factoryId, projectId, topN }));
      } catch (err) {
        throw new Error(traceError(err));
      }
    }
    case "sf_trace_cost_coverage": {
      try {
        const factoryId = args.factoryId !== undefined ? traceIdParam(args.factoryId) : undefined;
        const projectId = args.projectId !== undefined ? traceIdParam(args.projectId) : undefined;
        const requirementId = args.requirementId !== undefined ? traceIdParam(args.requirementId) : undefined;
        const limit = num("limit");
        if (args.limit !== undefined && (limit === undefined || !Number.isSafeInteger(limit) || limit < 1)) {
          throw new Error("Invalid trace limit");
        }
        return textResult(
          kernel.traces.costCoverage({
            factoryId,
            projectId,
            requirementId,
            q: str("q"),
            status: str("status"),
            from: str("from"),
            to: str("to"),
            limit,
          })
        );
      } catch (err) {
        throw new Error(traceError(err));
      }
    }
    case "sf_list_sessions":
      return textResult({
        sessions: kernel.sessions.list({
          factoryId: str("factoryId"),
          projectId: str("projectId"),
          status: str("status") as RunStatus | undefined,
          limit: num("limit"),
        }),
      });
    case "sf_get_session":
      return textResult(await kernel.sessions.get(String(args.sessionId ?? ""), str("factoryId")));
    case "sf_get_session_events":
      return textResult({
        events: kernel.sessions.getEvents(String(args.sessionId ?? ""), {
          factoryId: str("factoryId"),
          afterSeq: num("afterSeq") ?? 0,
        }),
      });
    case "sf_reconcile_run": {
      const factoryId = str("factoryId");
      if (!factoryId || (args.dryRun !== undefined && typeof args.dryRun !== "boolean")) throw new Error("Invalid recovery request");
      return textResult(await kernel.recovery.reconcileRun(String(args.sessionId ?? ""), factoryId, {
        dryRun: args.dryRun !== false, expectedSnapshot: str("expectedSnapshot"),
      }));
    }
    case "sf_resume_session":
      return textResult(
        await kernel.sessions.resume(String(args.sessionId ?? ""), {
          approvalId: str("approvalId"),
          grantRef: str("grantRef"),
          continuePlan: bool("continuePlan"),
          comparedRunId: str("comparedRunId"),
          expectedReceiptDigest: str("expectedReceiptDigest"),
          factoryId: str("factoryId"),
          approve: bool("approve"),
          reasoningEffort: str("reasoningEffort") as ReasoningEffort | undefined,
          wait: bool("wait") ?? false,
        })
      );
    case "sf_cancel_session":
      return textResult(
        await kernel.sessions.cancel(String(args.sessionId ?? ""), str("factoryId"))
      );
    case "sf_scope_get":
      return textResult(
        kernel.scopes.get(String(args.scope ?? "factory") as PersistenceScope, {
          factoryId: str("factoryId"),
          id: str("id"),
        })
      );
    case "sf_scope_update_memory":
      return textResult(
        kernel.scopes.updateMemory(
          String(args.scope ?? "factory") as PersistenceScope,
          String(args.markdown ?? ""),
          {
            factoryId: str("factoryId"),
            id: str("id"),
            append: bool("append"),
          }
        )
      );
    case "sf_adr_list": {
      const scope = str("scope") as AdrScope | undefined;
      return textResult({
        adrs: kernel.adrs.list({
          factoryId: str("factoryId"),
          projectId: str("projectId"),
          scopes: scope ? [scope] : undefined,
          queryText: str("queryText"),
          includeInactive: bool("includeInactive") ?? true,
        }),
      });
    }
    case "sf_adr_record":
      return textResult(
        kernel.adrs.record({
          scope: String(args.scope ?? "factory") as AdrScope,
          factoryId: str("factoryId"),
          projectId: str("projectId"),
          title: String(args.title ?? ""),
          category: str("category"),
          trigger: String(args.trigger ?? ""),
          decision: String(args.decision ?? ""),
          rationale: str("rationale"),
          autonomyRule: (str("autonomyRule") ?? "ask_human") as AdrAutonomyRule,
          supersedesId: str("supersedesId"),
          source: "manual_api",
        })
      );
    case "sf_decide":
      return textResult(
        await kernel.decisions.evaluate({
          factoryId: str("factoryId"),
          projectId: str("projectId"),
          gateId: str("gateId"),
          gate:
            args.gate && typeof args.gate === "object" && !Array.isArray(args.gate)
              ? (args.gate as DecisionGateConfig)
              : undefined,
          state: String(args.state ?? ""),
        })
      );
    case "sf_project_promote":
      return textResult(
        kernel.projects.promote(String(args.projectId ?? ""), str("factoryId"))
      );
    case "sf_workspace_list":
      return textResult({
        workspaces: kernel.workspaces.list({
          factoryId: str("factoryId"),
          projectId: str("projectId"),
          roleId: str("roleId"),
          status: str("status") as WorkspaceStatus | undefined,
        }),
      });
    case "sf_workspace_prune":
      return textResult(
        kernel.workspaces.prune({
          factoryId: str("factoryId"),
          projectId: str("projectId"),
          roleId: str("roleId"),
          includeActive: bool("includeActive"),
          deleteBranch: bool("deleteBranch"),
        })
      );
    case "sf_artifact_list":
      return textResult({
        artifacts: kernel.artifacts.list({
          factoryId: str("factoryId"),
          runId: str("runId"),
          projectId: str("projectId"),
          roleId: str("roleId"),
          kind: str("kind") as SideEffectKind | undefined,
          limit: num("limit"),
        }),
      });
    case "sf_daemon_status":
      return textResult(
        await kernel.daemon.status({
          includeCoherence: bool("includeCoherence") ?? true,
          probeRemotePeers: bool("probeRemotePeers") ?? false,
        })
      );
    case "sf_version_check":
      return textResult(
        await kernel.version.check({
          probeRemotePeers: bool("probeRemotePeers") ?? true,
        })
      );
    case "sf_global_overview":
      return textResult(
        await buildGlobalOverview(kernel, {
          probeRemotePeers: bool("probeRemotePeers") ?? false,
        })
      );
    case "sf_pool_status":
      return textResult(kernel.pool.status());
    case "sf_pool_reset_breaker": {
      const key = String(args.key ?? "");
      return textResult({
        reset: true,
        key,
        circuit: kernel.pool.reset(key),
      });
    }
    case "sf_scheduler_status":
      return textResult(kernel.getSchedulerStatus());
    case "sf_scheduler_tick":
      return textResult(
        await kernel.tickScheduler({
          waitForInFlight: bool("waitForInFlight") ?? true,
        })
      );
    case "sf_exceptions_list": {
      const items = kernel.exceptions.list({
        factoryId: str("factoryId"),
        projectId: str("projectId"),
        requirementId: str("requirementId"),
        specId: str("specId"),
        runId: str("runId"),
        category: str("category") as ExceptionCategory | undefined,
        severity: str("severity") as ExceptionSeverity | undefined,
        includeResolved: bool("includeResolved"),
        acknowledged: bool("acknowledged"),
      });
      return textResult({ count: items.length, exceptions: items });
    }
    case "sf_exception_resolve":
      return textResult(
        await resolveKernelException(
          kernel,
          String(args.id ?? ""),
          String(args.action ?? ""),
          {
            note: str("note"),
            replanHint: str("replanHint"),
          }
        )
      );
    case "sf_notifications_list": {
      const notifications = kernel.notifications.list({
        unreadOnly: bool("unreadOnly"),
        limit: num("limit"),
        category: str("category") as NotificationCategory | undefined,
        factoryId: str("factoryId"),
      });
      const unreadCount = kernel.notifications.list({ unreadOnly: true }).length;
      return textResult({
        unreadCount,
        count: notifications.length,
        notifications,
      });
    }
    case "sf_requirement_decompose":
      return textResult(
        await kernel.requirements.decompose({
          factoryId: str("factoryId"),
          projectId: String(args.projectId ?? ""),
          requirementId: String(args.requirementId ?? ""),
          riskLevel: str("riskLevel") as RiskLevel | undefined,
          tasks: Array.isArray(args.tasks) ? (args.tasks as DecomposeTaskInput[]) : undefined,
          autoEnqueue: bool("autoEnqueue"),
          overwrite: bool("overwrite"),
        })
      );
    case "sf_parallel_plan":
      return textResult(
        await kernel.parallel.plan({
          factoryId: str("factoryId"),
          planId: str("planId"),
          projectId: String(args.projectId ?? ""),
          requirementId: String(args.requirementId ?? ""),
          repoPath: str("repoPath"),
          baseSha: str("baseSha"),
          integrationBranch: str("integrationBranch"),
          failurePolicy: str("failurePolicy") as ParallelFailurePolicy | undefined,
          overlapPolicy: str("overlapPolicy") as ScopeOverlapPolicy | undefined,
          nodes: Array.isArray(args.nodes) ? (args.nodes as ParallelTaskInput[]) : [],
        })
      );
    case "sf_parallel_list": {
      const plans = kernel.parallel.list(str("factoryId"), str("projectId"));
      return textResult({ count: plans.length, plans });
    }
    case "sf_parallel_status":
      return textResult(kernel.parallel.get(String(args.planId ?? ""), str("factoryId")));
    case "sf_parallel_integrate":
      return textResult(
        await kernel.parallel.integrate(String(args.planId ?? ""), str("factoryId"), {
          branchPrefix: str("branchPrefix"),
          prepareFresh: bool("prepareFresh"),
          forbiddenPaths: strArr("forbiddenPaths"),
          highRiskPaths: strArr("highRiskPaths"),
          mechanicalFileThreshold: num("mechanicalFileThreshold"),
          deterministicChecks: Array.isArray(args.deterministicChecks)
            ? (args.deterministicChecks as DeterministicCheck[])
            : undefined,
        })
      );
    case "sf_parallel_rollback":
      return textResult(
        await kernel.parallel.rollback(
          String(args.planId ?? ""),
          String(args.failedTaskId ?? ""),
          str("factoryId"),
          {
            preserveWorktrees: bool("preserveWorktrees") ?? true,
          }
        )
      );
    case "sf_opt_readiness":
      return textResult(
        kernel.optimization.readiness({
          factoryId: str("factoryId"),
          projectId: str("projectId"),
          limit: num("limit"),
          minSamplesPerBucket: num("minSamplesPerBucket"),
          minTotalValidSamples: num("minTotalValidSamples"),
          minCoverageRate: num("minCoverageRate"),
        })
      );
    case "sf_opt_profiles": {
      const opts = {
        factoryId: str("factoryId"),
        projectId: str("projectId"),
        limit: num("limit"),
        excludeSynthetic: bool("excludeSynthetic"),
        excludeIncomplete: bool("excludeIncomplete"),
      };
      return textResult(
        bool("refresh")
          ? kernel.optimization.profiles({ ...opts, persist: true })
          : kernel.optimization.getProfiles(opts)
      );
    }
    case "sf_opt_evaluate":
      return textResult(
        await kernel.optimization.evaluatePolicy({
          policyId: str("policyId"),
          candidatePolicy:
            args.candidatePolicy && typeof args.candidatePolicy === "object"
              ? (args.candidatePolicy as OptimizationPolicy)
              : undefined,
          baselinePolicy:
            args.baselinePolicy && typeof args.baselinePolicy === "object"
              ? (args.baselinePolicy as OptimizationPolicy)
              : undefined,
          factoryId: str("factoryId"),
          projectId: str("projectId"),
          limit: num("limit"),
        })
      );
    case "sf_opt_policy_mode":
      return textResult(
        kernel.optimization.setPolicyMode(
          String(args.policyId ?? ""),
          String(args.mode ?? "disabled") as PolicyLifecycleMode,
          {
            confirm: bool("confirm"),
            factoryId: str("factoryId"),
            projectId: str("projectId"),
            policy:
              args.policy && typeof args.policy === "object"
                ? (args.policy as OptimizationPolicy)
                : undefined,
          }
        )
      );
    case "sf_opt_experience_list": {
      if (bool("extract")) {
        const added = kernel.optimization.extractExperiences({
          factoryId: str("factoryId"),
          projectId: str("projectId"),
          minSuccessRepeats: num("minSuccessRepeats"),
        });
        return textResult({
          extractedCount: added.length,
          added,
          experiences: kernel.optimization.experiences({
            status: str("status") as ExperienceStatus | undefined,
            kind: str("kind") as ExperienceKind | undefined,
            factoryId: str("factoryId"),
            projectId: str("projectId"),
            roleId: str("roleId"),
          }),
        });
      }
      const experiences = kernel.optimization.experiences({
        status: str("status") as ExperienceStatus | undefined,
        kind: str("kind") as ExperienceKind | undefined,
        factoryId: str("factoryId"),
        projectId: str("projectId"),
        roleId: str("roleId"),
      });
      return textResult({ count: experiences.length, experiences });
    }
    case "sf_opt_experience_decide": {
      const id = String(args.id ?? "");
      const decision = String(args.decision ?? "");
      if (decision === "approve") {
        return textResult(
          kernel.optimization.approveExperience(id, {
            targetType: str("targetType") as ExperienceTargetType | undefined,
            scope: str("scope") as PersistenceScope | undefined,
            scopeId: str("scopeId"),
            adrTitle: str("adrTitle"),
            category: str("category"),
            factoryId: str("factoryId"),
            projectId: str("projectId"),
          })
        );
      }
      if (decision === "reject") {
        return textResult(kernel.optimization.rejectExperience(id, str("reason")));
      }
      if (decision === "rollback") {
        return textResult(kernel.optimization.rollbackExperience(id));
      }
      throw new Error(`Invalid experience decision '${decision}'. Expected approve|reject|rollback.`);
    }
    case "sf_opt_calibrate":
      return textResult(
        await kernel.optimization.calibrate({
          factoryId: str("factoryId"),
          projectId: str("projectId"),
          limit: num("limit"),
          currentMinConfidence: num("currentMinConfidence"),
        })
      );
    case "sf_opt_workflow_advice":
      return textResult(
        await kernel.optimization.workflowAdvice({
          factoryId: str("factoryId"),
          projectId: str("projectId"),
          pipelineId: str("pipelineId"),
          topN: num("topN"),
        })
      );
    default:
      throw new Error(`Unknown MCP tool: ${name}`);
  }
}

async function readMcpResource(kernel: SoftwareFactoryKernel, uri: string): Promise<unknown> {
  if (uri === "sf://presets") {
    return { presets: kernel.presets.list() };
  }
  if (uri === "sf://agent-pool") {
    return kernel.agentPool.get();
  }
  if (uri === "sf://factories") {
    return {
      defaultFactoryId: kernel.factories.getDefaultId() ?? null,
      factories: kernel.factories.list(),
    };
  }
  const factoryCfgMatch = uri.match(/^sf:\/\/factories\/([^/]+)\/config$/);
  if (factoryCfgMatch) {
    return kernel.factories.getConfig(decodeURIComponent(factoryCfgMatch[1]!));
  }
  const factoryProjectsMatch = uri.match(/^sf:\/\/factories\/([^/]+)\/projects$/);
  if (factoryProjectsMatch) {
    const fid = decodeURIComponent(factoryProjectsMatch[1]!);
    return { factoryId: fid, projects: kernel.projects.list(fid) };
  }
  const factoryPipelinesMatch = uri.match(/^sf:\/\/factories\/([^/]+)\/pipelines$/);
  if (factoryPipelinesMatch) {
    const fid = decodeURIComponent(factoryPipelinesMatch[1]!);
    return { factoryId: fid, pipelines: kernel.pipelines.list(fid) };
  }
  const sessionMatch = uri.match(/^sf:\/\/sessions\/([^/]+)$/);
  if (sessionMatch) {
    return kernel.sessions.get(decodeURIComponent(sessionMatch[1]!));
  }
  throw new Error(`Unsupported resource URI: ${uri}`);
}
