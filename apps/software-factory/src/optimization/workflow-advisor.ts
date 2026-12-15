import { workflowStore, type WorkflowDefinition } from "../delivery/workflows.js";
import type { ProjectCheckOptions } from "../onboarding/check.js";
import type { DeliveryTree } from "../onboarding/model.js";
import { analyzeCriticalPath, type CriticalPathAnalysis } from "../trace/analytics.js";
import type { TraceDetail } from "../trace/api.js";
import type { PipelineConfig } from "../types.js";

export type WorkflowRecommendationCategory = "bottleneck" | "high_rework" | "redundant_node";

export interface WorkflowOptimizationRecommendation {
  id: string;
  category: WorkflowRecommendationCategory;
  targetType: "node" | "stage";
  targetId: string;
  severity: "high" | "medium" | "low";
  summary: string;
  suggestedAction: string;
  evidence: {
    runCount: number;
    avgDurationMs?: number;
    shareOfTotal?: number;
    waitRatio?: number;
    avgAttempts?: number;
    skipRate?: number;
    failureRate?: number;
  };
}

export interface NodeReworkStats {
  nodeId: string;
  runCount: number;
  totalAttempts: number;
  avgAttempts: number;
  maxAttempts: number;
  skippedRuns: number;
  skipRate: number;
  failedRuns: number;
  failureRate: number;
  totalDurationMs: number;
}

export interface WorkflowDraftTarget {
  configDir: string;
  factoryId: string;
  projectId: string;
}

export type SaveWorkflowDraftFn = (
  draft: DeliveryTree,
  options: ProjectCheckOptions,
  config?: PipelineConfig
) => Promise<WorkflowDefinition | unknown> | WorkflowDefinition | unknown;

export interface AdviseWorkflowOptions {
  traces: TraceDetail[];
  /** Minimum fraction of total execution time (0..1) for a node/stage to be flagged as bottleneck (default 0.35). */
  bottleneckShareThreshold?: number;
  /** Minimum average attempts per run to flag a node as high-rework (default 1.5, strict `>`). */
  reworkAttemptThreshold?: number;
  topN?: number;
  tree?: DeliveryTree;
  checkOptions?: ProjectCheckOptions;
  pipeline?: PipelineConfig;
  storeTarget?: WorkflowDraftTarget;
  saveDraft?: SaveWorkflowDraftFn;
}

export interface WorkflowOptimizationReport {
  analyzedRuns: number;
  criticalPath: CriticalPathAnalysis;
  nodeStats: NodeReworkStats[];
  recommendations: WorkflowOptimizationRecommendation[];
  candidatePipeline?: PipelineConfig;
  savedDraft?: WorkflowDefinition | unknown;
  activated: false;
  generatedAt: string;
}

function finiteNum(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function collectNodeReworkStats(traces: TraceDetail[]): NodeReworkStats[] {
  interface NodeRunEntry {
    attempts: number;
    allSkipped: boolean;
    anyFailed: boolean;
    durationMs: number;
  }
  const perNode = new Map<string, Map<string, NodeRunEntry>>();

  for (const trace of traces) {
    const spans = trace.projection.spans.filter((s) => !s.superseded && s.nodeId);
    const byNodeInRun = new Map<string, typeof spans>();
    for (const span of spans) {
      const nodeId = span.nodeId!;
      const list = byNodeInRun.get(nodeId) ?? [];
      list.push(span);
      byNodeInRun.set(nodeId, list);
    }

    for (const [nodeId, nodeSpans] of byNodeInRun.entries()) {
      const explicitAttempts = nodeSpans
        .map((s) => s.attempt)
        .filter((a): a is number => typeof a === "number" && Number.isFinite(a) && a >= 1);

      const leafSpans = nodeSpans.filter(
        (s) => s.kind === "agent" || s.kind === "check" || s.kind === "decision" || s.kind === "tool"
      );
      const countSource = leafSpans.length > 0 ? leafSpans : nodeSpans;

      let attempts = 1;
      if (explicitAttempts.length > 0) {
        attempts = Math.max(Math.max(...explicitAttempts), new Set(explicitAttempts).size);
      } else {
        // When attempt numbers are omitted, multiple non-tool spans of the same kind indicate retries
        const byKind = new Map<string, number>();
        for (const s of countSource) {
          if (s.kind === "tool") continue;
          byKind.set(s.kind, (byKind.get(s.kind) ?? 0) + 1);
        }
        attempts = Math.max(1, ...byKind.values(), 0);
      }

      const allSkipped = nodeSpans.every((s) => s.status === "skipped");
      const anyFailed = nodeSpans.some(
        (s) => s.status === "failed" || s.status === "blocked" || s.status === "rejected"
      );
      const durationMs = countSource.reduce(
        (sum, s) => sum + finiteNum(s.durationMs) + finiteNum(s.waitingMs),
        0
      );

      const runMap = perNode.get(nodeId) ?? new Map<string, NodeRunEntry>();
      runMap.set(trace.summary.runId, { attempts, allSkipped, anyFailed, durationMs });
      perNode.set(nodeId, runMap);
    }
  }

  const out: NodeReworkStats[] = [];
  for (const [nodeId, runMap] of perNode.entries()) {
    const entries = [...runMap.values()];
    const runCount = entries.length;
    const totalAttempts = entries.reduce((sum, e) => sum + e.attempts, 0);
    const maxAttempts = Math.max(...entries.map((e) => e.attempts));
    const skippedRuns = entries.filter((e) => e.allSkipped).length;
    const failedRuns = entries.filter((e) => e.anyFailed).length;
    const totalDurationMs = entries.reduce((sum, e) => sum + e.durationMs, 0);

    out.push({
      nodeId,
      runCount,
      totalAttempts,
      avgAttempts: runCount > 0 ? Number((totalAttempts / runCount).toFixed(3)) : 0,
      maxAttempts,
      skippedRuns,
      skipRate: runCount > 0 ? Number((skippedRuns / runCount).toFixed(3)) : 0,
      failedRuns,
      failureRate: runCount > 0 ? Number((failedRuns / runCount).toFixed(3)) : 0,
      totalDurationMs,
    });
  }

  out.sort((a, b) => b.avgAttempts - a.avgAttempts || b.totalDurationMs - a.totalDurationMs);
  return out;
}

function buildCandidatePipeline(
  pipeline: PipelineConfig | undefined,
  recommendations: WorkflowOptimizationRecommendation[]
): PipelineConfig | undefined {
  if (!pipeline) return undefined;
  const candidate = structuredClone(pipeline);
  const hasHighRework = recommendations.some((r) => r.category === "high_rework");
  const hasBottleneck = recommendations.some((r) => r.category === "bottleneck");

  if (hasHighRework) {
    const prevRounds = candidate.limits?.maxRepairRounds ?? 2;
    candidate.limits = {
      ...candidate.limits,
      maxRepairRounds: Math.max(prevRounds, 3),
    };
  }
  if (hasBottleneck || hasHighRework || recommendations.length > 0) {
    const tags = new Set(candidate.metadata.tags ?? []);
    tags.add("advisor-draft");
    candidate.metadata = {
      ...candidate.metadata,
      tags: [...tags],
      description: [
        candidate.metadata.description?.trim(),
        `Optimization draft (${recommendations.length} recommendation(s))`,
      ]
        .filter(Boolean)
        .join(" | "),
    };
  }
  return candidate;
}

/**
 * Analyzes historical Trace critical paths and node retry/rework patterns across runs
 * to identify bottlenecks, high-rework nodes (`avgAttempts > 1.5`), and redundant nodes.
 * Can save a non-active candidate workflow draft via `saveDraft` or `workflowStore(...).save(...)`
 * and NEVER calls `activate()`.
 */
export async function adviseWorkflowOptimizations(
  options: AdviseWorkflowOptions
): Promise<WorkflowOptimizationReport> {
  const traces = options.traces ?? [];
  const bottleneckShareThreshold = options.bottleneckShareThreshold ?? 0.35;
  const reworkAttemptThreshold = options.reworkAttemptThreshold ?? 1.5;
  const criticalPath = analyzeCriticalPath(traces, { topN: options.topN ?? 10 });
  const nodeStats = collectNodeReworkStats(traces);
  const recommendations: WorkflowOptimizationRecommendation[] = [];

  const minChronicRuns = traces.length >= 2 ? 2 : 1;
  const totalDuration = criticalPath.totalDurationMs;

  // (a) Chronic bottleneck nodes & stages
  for (const node of criticalPath.slowestNodes) {
    if (node.runCount < minChronicRuns || totalDuration <= 0) continue;
    const share = node.totalMs / totalDuration;
    if (share < bottleneckShareThreshold) continue;
    const waitRatio = node.totalMs > 0 ? node.waitingMs / node.totalMs : 0;
    const isWaitDominated = waitRatio >= 0.5;
    recommendations.push({
      id: `rec-bottleneck-node-${node.nodeId}`,
      category: "bottleneck",
      targetType: "node",
      targetId: node.nodeId,
      severity: share >= 0.55 ? "high" : "medium",
      summary: `Node '${node.nodeId}' accounts for ${Math.round(share * 100)}% of total duration across ${node.runCount} run(s).`,
      suggestedAction: isWaitDominated ? "reduce_wait_gate" : "split_or_parallelize",
      evidence: {
        runCount: node.runCount,
        avgDurationMs: Math.round(node.avgDurationMs),
        shareOfTotal: Number(share.toFixed(3)),
        waitRatio: Number(waitRatio.toFixed(3)),
      },
    });
  }

  for (const stage of criticalPath.slowestStages) {
    if (stage.runCount < minChronicRuns || totalDuration <= 0) continue;
    const share = stage.totalMs / totalDuration;
    if (share < bottleneckShareThreshold) continue;
    const waitRatio = stage.totalMs > 0 ? stage.waitingMs / stage.totalMs : 0;
    const alreadyCoveredByNode = recommendations.some(
      (r) => r.category === "bottleneck" && r.targetType === "node" && r.targetId === stage.stage
    );
    if (alreadyCoveredByNode) continue;
    recommendations.push({
      id: `rec-bottleneck-stage-${stage.stage}`,
      category: "bottleneck",
      targetType: "stage",
      targetId: stage.stage,
      severity: share >= 0.55 ? "high" : "medium",
      summary: `Stage '${stage.stage}' accounts for ${Math.round(share * 100)}% of total duration across ${stage.runCount} run(s).`,
      suggestedAction: waitRatio >= 0.5 ? "reduce_wait_gate" : "optimize_stage_route",
      evidence: {
        runCount: stage.runCount,
        avgDurationMs: Math.round(stage.avgDurationMs),
        shareOfTotal: Number(share.toFixed(3)),
        waitRatio: Number(waitRatio.toFixed(3)),
      },
    });
  }

  // (b) High-rework nodes (avgAttempts > 1.5)
  for (const stat of nodeStats) {
    if (stat.avgAttempts > reworkAttemptThreshold) {
      recommendations.push({
        id: `rec-rework-${stat.nodeId}`,
        category: "high_rework",
        targetType: "node",
        targetId: stat.nodeId,
        severity: stat.avgAttempts >= 2.5 ? "high" : "medium",
        summary: `Node '${stat.nodeId}' averages ${stat.avgAttempts} attempts/run across ${stat.runCount} run(s) (failureRate=${Math.round(stat.failureRate * 100)}%).`,
        suggestedAction: "add_precheck_or_refine_prompt",
        evidence: {
          runCount: stat.runCount,
          avgAttempts: stat.avgAttempts,
          failureRate: stat.failureRate,
        },
      });
    }
  }

  // (c) Low-value / redundant nodes (always skipped OR zero impact across runs)
  const seenRedundant = new Set<string>();
  for (const stat of nodeStats) {
    const alwaysSkipped = stat.runCount >= 1 && stat.skipRate === 1;
    const zeroImpact =
      stat.runCount >= minChronicRuns &&
      stat.totalDurationMs === 0 &&
      stat.failedRuns === 0 &&
      stat.avgAttempts <= 1;
    if (alwaysSkipped || zeroImpact) {
      seenRedundant.add(stat.nodeId);
      recommendations.push({
        id: `rec-redundant-${stat.nodeId}`,
        category: "redundant_node",
        targetType: "node",
        targetId: stat.nodeId,
        severity: "low",
        summary: alwaysSkipped
          ? `Node '${stat.nodeId}' was skipped in 100% of ${stat.runCount} observed run(s).`
          : `Node '${stat.nodeId}' had zero measured execution time and zero failures across ${stat.runCount} run(s).`,
        suggestedAction: "remove_or_bypass",
        evidence: {
          runCount: stat.runCount,
          skipRate: stat.skipRate,
          avgDurationMs: 0,
          failureRate: stat.failureRate,
        },
      });
    }
  }

  // Also flag workflow nodes that never executed at all when a tree is supplied alongside traces
  if (options.tree && traces.length >= minChronicRuns) {
    const observedNodeIds = new Set(nodeStats.map((s) => s.nodeId));
    for (const node of options.tree.nodes) {
      if (!observedNodeIds.has(node.id) && !seenRedundant.has(node.id)) {
        recommendations.push({
          id: `rec-redundant-${node.id}`,
          category: "redundant_node",
          targetType: "node",
          targetId: node.id,
          severity: "low",
          summary: `Workflow node '${node.id}' was never executed across ${traces.length} analyzed run(s).`,
          suggestedAction: "remove_or_bypass",
          evidence: {
            runCount: 0,
            skipRate: 1,
          },
        });
      }
    }
  }

  const candidatePipeline = buildCandidatePipeline(options.pipeline, recommendations);
  let savedDraft: WorkflowDefinition | unknown;

  if (options.tree && recommendations.length > 0) {
    const draftTree = structuredClone(options.tree);
    if (options.saveDraft) {
      savedDraft = await options.saveDraft(
        draftTree,
        options.checkOptions as ProjectCheckOptions,
        candidatePipeline
      );
    } else if (options.storeTarget && options.checkOptions) {
      const store = workflowStore(
        options.storeTarget.configDir,
        options.storeTarget.factoryId,
        options.storeTarget.projectId
      );
      // Save only as an inactive candidate draft; never call store.activate().
      savedDraft = await store.save(draftTree, options.checkOptions, candidatePipeline);
    }
  }

  return {
    analyzedRuns: traces.length,
    criticalPath,
    nodeStats,
    recommendations,
    ...(candidatePipeline ? { candidatePipeline } : {}),
    ...(savedDraft !== undefined ? { savedDraft } : {}),
    activated: false,
    generatedAt: new Date().toISOString(),
  };
}
