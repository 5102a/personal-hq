export * from "../types.js";
export type { TraceInput, TraceEvent, TraceStatus, TraceKind, TraceCoverage, TraceJournal } from "../trace/model.js";
export { projectTrace, type TraceProjection, type TraceSpan } from "../trace/project.js";
export {
  configuredTraces,
  type TraceScope,
  type TraceQuery,
  type TraceSummary,
  type TraceDetail,
  type HostToolSpan,
  type TraceCostCoverageFilter,
  type TraceSandboxReplayOptions,
} from "../trace/api.js";
export {
  analyzeCriticalPath,
  compareRuns,
  diagnoseTrace,
  summarizeCostAndCoverage,
  type AdapterToolCoverage,
  type CheckDiff,
  type CheckDiffOutcome,
  type CostAndCoverageSummary,
  type CostBucket,
  type CriticalPathAnalysis,
  type CriticalPathSpan,
  type FailureMode,
  type FieldDelta,
  type NodeTimingSummary,
  type RequirementCostBucket,
  type RetryChainStep,
  type RouteDelta,
  type RunComparison,
  type SpanDiff,
  type StageTimingSummary,
  type TraceDiagnosis,
} from "../trace/analytics.js";
export {
  PersistentTraceIndex,
  type TraceIndexEntry,
  type TraceIndexFilter,
  type TraceIndexQueryStats,
} from "../trace/index-store.js";
export {
  cleanupSandboxReplay,
  prepareSandboxReplay,
  type SandboxReplayHandle,
  type SandboxReplayOptions,
} from "../trace/sandbox.js";
export {
  VALID_REASONING_EFFORTS,
  findStructuredFileById,
  isProviderCompatibleWithTransport,
  loadFactoryConfig,
  loadPipelineConfig,
  loadProjectConfig,
  loadSharedAgentPool,
  loadWorkOrder,
  resolveEffectiveReasoningEffort,
  resolveEffectiveWorkOrder,
  resolveRoleDefinition,
  resolveRoleProviders,
  resolveSharedAgentPoolPath,
  validateAgentPoolConfig,
  validateFactoryConfig,
  validatePipelineConfig,
  validateProjectConfig,
  validateWorkOrder,
  type LoadFactoryConfigOptions,
  type ResolveWorkOrderOptions,
  type ResolvedWorkOrderResult,
} from "../config/loader.js";
export {
  DEFAULT_OFFICIAL_PRESET_ID,
  getBuiltinPreset,
  listBuiltinPresets,
  type BuiltinFactoryPreset,
  type BuiltinPresetRenderOptions,
  type MaterializedPresetBundle,
} from "../presets/index.js";
export { resumeRun, runWorkOrder, type ResumeRunOptions, type RunWorkOrderOptions } from "../engine/orchestrator.js";
export {
  buildA2aRoleMetadata,
  compileRoleForLocalCli,
  type CompiledCliInvocation,
  type CompiledStage,
} from "../profiles/compiler.js";
export { importNativeAgentFile } from "../profiles/importer.js";
export { AetherHubClient } from "../aether/hub-client.js";
export {
  FactoryEventBus,
  readSessionEvents,
  type EventSubscriptionFilter,
  type FactoryEventListener,
} from "./event-bus.js";
export {
  FactoryRegistryStore,
  defaultFactoryHomeDir,
  findPackageRoot,
  getPackageVersion,
  slugifyFactoryId,
  type CreateManagedFactoryInput,
  type RegisterFactoryInput,
} from "./registry.js";
export {
  SoftwareFactoryKernel,
  buildGlobalOverview,
  createFactoryKernel,
  resolveKernelException,
  type ApproveSessionOptions,
  type CreateWorkOrderInput,
  type EvaluateDecisionInput,
  type FactoryKernelOptions,
  type ResumeSessionOptions,
  type SanitizedFactoryConfigView,
  type StartSessionOptions,
  type StartSessionResult,
  type UpsertProjectInput,
} from "./kernel.js";
export {
  executeDecisionGate,
  type RunDecisionGateOptions,
} from "../decision/engine.js";
export {
  invokeDecisionWithFallback,
  type DecisionInvokeOptions,
  type DecisionQuestionTransport,
} from "../decision/protocols.js";
export {
  formatAdrsForPrompt,
  listAdrsInDir,
  parseAdrMarkdown,
  recallAdrs,
  recordAdr,
  renderAdrMarkdown,
  supersedeAdr,
  type AdrDirContext,
  type CreateAdrInput,
  type RecallAdrsOptions,
} from "../state/adr-store.js";
export {
  appendScopeLedger,
  discoverBridgedProjectGuides,
  hydrateContextBundle,
  initializeNativeProjectDir,
  readScopeSnapshot,
  recordRoleInvocation,
  resolveScopeFiles,
  syncRoleCooldown,
  updateScopeState,
  writeScopeContext,
  writeScopeMemory,
  type HydrateBundleInput,
  type RoleInvocationRecord,
  type ScopePathContext,
} from "../state/scoped-store.js";
export {
  listArtifacts,
  listWorkspaces,
  pruneWorkspaces,
  recordSideEffect,
  updateWorkspaceStatus,
  upsertWorkspaceRecord,
  type ListArtifactsFilter,
  type ListWorkspacesFilter,
  type PruneWorkspacesOptions,
  type PruneWorkspacesResult,
} from "../state/workspace-ledger.js";
export {
  RemoteFactoryClient,
  createRemoteFactoryClient,
  type RemoteFactoryClientOptions,
} from "./remote-client.js";
export { coordinateAction, type ExternalAction, type ActionGrant, type ActionObservation } from "../state/actions.js";
export { staleChecks } from "../engine/inputs.js";
export type { SessionSignal, SignalHost, SignalResult, ApprovalBinding, NodeQuery } from "../state/signals.js";
export { watchReadySessions, type ReadySessionResult } from "./ready.js";
export { localMappingAgent } from "../onboarding/agent.js";
export { onboardProject } from "../onboarding/map.js";
export {
  checkProject, type ProjectCheckOptions, type ProjectCheckReport, type NodeReadiness, type ProbeRequest, type ProbeResponse,
} from "../onboarding/check.js";
export type { TrialResult } from "../onboarding/trial.js";
export { replayDelivery } from "../onboarding/replay.js";
export type {
  DeliveryEvent, DeliveryKind, DeliverySource, DeliveryTrace, DeliveryTree, MappedNode,
  MappingInput, NodeProposal, OnboardOptions, ReplayIssue, ReplayReport,
} from "../onboarding/model.js";
export type { Requirement, RequirementInput, RequirementRun } from "../delivery/requirements.js";
export type { WorkflowDefinition, WorkflowDiff } from "../delivery/workflows.js";
export type { SaveWorkflowOptions } from "../delivery/api.js";
export type { ApprovalRequest, ApprovalDecision } from "../delivery/approvals.js";
export {
  DaemonLockError,
  acquireDaemonLock,
  inspectDaemonLock,
  isPidAlive,
  readDaemonLock,
  resolveDaemonLockPath,
  type DaemonLockHandle,
  type DaemonLockInspection,
  type DaemonLockRecord,
} from "../daemon/lock.js";
export {
  computeBuildFingerprint,
  computeWebVersion,
  defaultProbeGlobalCli,
  inspectVersionCoherence,
  planUpgradeOrRollback,
  readVersionHistory,
  recordVersionSnapshot,
  resolveVersionHistoryPath,
  rollbackVersion,
  type BuildFingerprint,
  type GlobalCliProbeResult,
  type InspectVersionCoherenceOptions,
  type VersionHistoryFile,
  type VersionSnapshot,
  type VersionTransitionPlan,
} from "../daemon/version.js";
export {
  getDaemonStatus,
  readDaemonDescriptor,
  resolveDaemonDescriptorPath,
  restartDaemon,
  startDaemonDetached,
  stopDaemon,
  type RestartDaemonOptions,
  type StartDaemonDetachedOptions,
  type StopDaemonResult,
} from "../daemon/lifecycle.js";
export {
  DEFAULT_BACKOFF_BASE_MS,
  DEFAULT_FAILURE_THRESHOLD,
  DEFAULT_LEASE_TTL_MS,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MAX_COOLDOWN_MS,
  GlobalPoolRuntime,
  providerModelKey,
  quotaBucketKey,
  type AcquireLeaseInput,
  type AcquireLeaseResult,
  type CircuitAvailability,
  type CircuitBreakerState,
  type CircuitPolicyOverrides,
  type CircuitState,
  type GlobalPoolRuntimeFile,
  type GlobalPoolRuntimeOptions,
  type PoolLease,
  type PoolRuntimeSnapshot,
  type PoolRuntimeSummary,
  type ProbeAcquireResult,
  type ReapLeasesResult,
  type ReleaseLeaseResult,
  type ReleaseRunLeasesResult,
  type RenewLeaseResult,
} from "../runtime/pool-runtime.js";
export {
  AutonomousScheduler,
  DEFAULT_MAX_CONCURRENT_RUNS,
  DEFAULT_SCHEDULER_INTERVAL_MS,
  readSchedulerLockHolder,
  resolveSchedulerLockPath,
  type AutonomousSchedulerOptions,
  type DispatchPolicyContext,
  type DispatchPolicyDecision,
  type PoolCheckContext,
  type PoolCheckResult,
  type QueuedCandidate,
  type SchedulerDispatchResult,
  type SchedulerStatus,
  type SchedulerTickSummary,
} from "../runtime/scheduler.js";
export {
  DEFAULT_SILENT_TIMEOUT_MS,
  HEARTBEAT_FILENAME,
  TaskWatchdog,
  readRunHeartbeat,
  writeRunHeartbeat,
  type RemotePeerProbe,
  type RemotePeerProbeContext,
  type RunHeartbeat,
  type TaskWatchdogOptions,
  type WatchdogAlert,
  type WatchdogHealthStatus,
  type WatchdogStatus,
  type WriteRunHeartbeatInput,
} from "../runtime/watchdog.js";
export {
  RECONCILIATION_FILENAME,
  hasReconciliationMarker,
  readReconciliationReport,
  reconcileOnStartup,
  reconcileRun,
  type ReconcileRunOptions,
  type ReconcileRunResult,
  type ReconcileStartupOptions,
  type ReconcileStartupSummary,
  type ReconciliationReport,
  type SuggestedReconciliationAction,
} from "../runtime/recovery.js";
export {
  ExceptionCenter,
  type ExceptionCategory,
  type ExceptionCenterOptions,
  type ExceptionFilter,
  type ExceptionItem,
  type ExceptionSeverity,
  type PoolCircuitSnapshotLike,
  type PoolSnapshotLike,
  type ReconciliationRecordLike,
  type ResolveExceptionOptions,
  type WatchdogAlertLike,
} from "../runtime/exceptions.js";
export {
  QuietNotifier,
  type ListNotificationsOptions,
  type NotificationCategory,
  type NotifyInput,
  type QuietNotification,
  type QuietNotifierOptions,
} from "../runtime/notifier.js";
export {
  decomposeRequirement,
  listCandidateWorkOrders,
  listQueuedWorkOrders,
  markQueuedWorkOrderDispatched,
  type CandidateWorkOrderRecord,
  type DecomposeRequirementInput,
  type DecomposeTaskInput,
  type DecomposedSpecPlan,
  type QueuedWorkOrderRecord,
  type RequirementDecomposePlan,
} from "../delivery/decompose.js";
