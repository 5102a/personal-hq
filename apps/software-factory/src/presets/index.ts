import type { FactoryPresetSummary, TransportMode } from "../types.js";

export interface BuiltinPresetRenderOptions {
  factoryId: string;
  name?: string;
  description?: string;
  transportMode?: TransportMode;
}

export interface MaterializedPresetBundle {
  presetId: string;
  factoryYaml: string;
  pipelines: Record<string, string>;
}

export interface BuiltinFactoryPreset {
  summary: FactoryPresetSummary;
  render(opts: BuiltinPresetRenderOptions): MaterializedPresetBundle;
}

const FEATURE_DEV_PIPELINE_YAML = `apiVersion: software-factory/v1
kind: PipelineConfig
metadata:
  id: feature-dev
  name: Feature Development Pipeline
  description: Local checks and independent review, then mandatory lane screenshot comparison and human acceptance for UI changes.
  tags: [official, feature]
stages:
  - intake
  - plan
  - build
  - verify
  - repair
  - gate
roles:
  planner: planner
  builder: builder
  reviewer: reviewer
limits:
  maxRepairRounds: 2
  escalateAfterSameCause: 2
  stepTimeoutSec: 300
  maxTotalMinutes: 25
governance:
  onYellow: pause_for_approval
  onRed: block
  autoMergeOnGreen: false
`;

const BUGFIX_PIPELINE_YAML = `apiVersion: software-factory/v1
kind: PipelineConfig
metadata:
  id: bugfix
  name: Bug Fix Pipeline
  description: Reproduce the defect first, isolate root cause, apply minimal patch, and verify regression.
  tags: [official, bugfix]
stages:
  - intake
  - plan
  - build
  - verify
  - repair
  - gate
roles:
  planner: planner
  builder: builder
  reviewer: reviewer
roleOverrides:
  planner:
    persona:
      instructions:
        - Reproduce the defect with a failing test before proposing a minimal fix.
  builder:
    persona:
      instructions:
        - Keep the patch strictly focused on root cause without unrelated refactoring.
limits:
  maxRepairRounds: 3
  escalateAfterSameCause: 2
  stepTimeoutSec: 240
  maxTotalMinutes: 20
governance:
  onYellow: pause_for_approval
  onRed: block
  autoMergeOnGreen: false
`;

const RELEASE_PIPELINE_YAML = `apiVersion: software-factory/v1
kind: PipelineConfig
metadata:
  id: release
  name: Release & Hardening Pipeline
  description: Version bump, changelog verification, packaging check, and strict pre-release review.
  tags: [official, release]
stages:
  - intake
  - plan
  - build
  - verify
  - repair
  - gate
roles:
  planner: planner
  builder: builder
  reviewer: reviewer
roleOverrides:
  reviewer:
    persona:
      instructions:
        - Audit changelog accuracy, version metadata, public exports, and privacy hygiene before approving.
limits:
  maxRepairRounds: 1
  escalateAfterSameCause: 1
  stepTimeoutSec: 300
  maxTotalMinutes: 20
governance:
  onYellow: pause_for_approval
  onRed: block
  autoMergeOnGreen: false
`;

function renderProvidersBlock(transportMode: TransportMode): string {
  if (transportMode === "local-only") {
    return `providers:
  # Direct local CLI agents (transportMode: local-only)
  local-agy:
    kind: local-cli
    preset: agy
    agyBuildMode: accept-edits
    timeoutSec: 300

  local-codex:
    kind: local-cli
    preset: codex
    codexBuildSandbox: workspace-write
    timeoutSec: 300

  local-claude:
    kind: local-cli
    preset: claude
    timeoutSec: 300

  # Zero-token local mock provider for pipeline smoke tests
  mock-local:
    kind: mock`;
  }

  return `providers:
  # Unified AetherDesk A2A Hub agents (peer: local routes through your local AetherDesk Hub)
  local-agy:
    kind: aether-a2a
    peer: local
    agentId: agy
    remoteMode: patch
    timeoutSec: 300

  local-codex:
    kind: aether-a2a
    peer: local
    agentId: codex
    remoteMode: patch
    timeoutSec: 300

  local-claude:
    kind: aether-a2a
    peer: local
    agentId: claude
    remoteMode: patch
    timeoutSec: 300

  # Zero-token local mock provider for pipeline smoke tests
  mock-local:
    kind: mock`;
}

function renderSoftwareDevFactoryYaml(opts: {
  name: string;
  description: string;
  transportMode: TransportMode;
}): string {
  const safeName = JSON.stringify(opts.name);
  const safeDesc = JSON.stringify(opts.description);
  const hubSection =
    opts.transportMode === "aether-hub"
      ? `aetherHub:
  # Auto-discovers AetherDesk agent-hub.json (zero tokens stored in YAML)
  autoDiscover: true
  callerAgent: software-factory
`
      : "";

  return `apiVersion: software-factory/v1
kind: FactoryConfig
metadata:
  name: ${safeName}
  description: ${safeDesc}

runtime:
  runsDir: ./runs
  ledgerPath: ./ledger/runs.jsonl
  # Single transport track: "aether-hub" (AetherDesk A2A Hub) | "local-only" (direct local CLIs)
  transportMode: ${opts.transportMode}
  # Windows zero-popup execution mode: auto | pythonw | node-hidden
  silentExecMode: auto
  pythonwPath: ""

${hubSection}${renderProvidersBlock(opts.transportMode)}

roles:
  planner:
    primary:
      provider: local-agy
      reasoningEffort: high
    fallback:
      - provider: local-codex
        reasoningEffort: high
      - provider: local-claude
        reasoningEffort: high
    persona:
      title: Principal Software Architect
      background: >
        Designs minimal, modular, contract-first execution plans with clear
        file boundaries, testability, and zero unnecessary dependencies.
      instructions:
        - Inspect existing interfaces and callers before proposing edits.
        - Keep plannedFiles strictly inside WorkOrder allowedPaths.
    capabilities:
      tools:
        allow: [read_file, search, glob]
        deny: [write_file, edit_file, shell_write]
      mcpServers:
        allow: []
        deny: []
      skills: []
      directories:
        read: ["**"]
        write: []
        deny: [".env*", "holdout/**"]

  builder:
    primary:
      provider: local-codex
      reasoningEffort: auto
    escalateAfterFailures: 2
    fallback:
      - provider: local-claude
        reasoningEffort: high
      - provider: local-agy
        reasoningEffort: medium
    persona:
      title: Senior Implementation Engineer
      background: >
        Implements production-grade, minimal, readable changes strictly inside
        the isolated git worktree and assigned directory boundaries.
      instructions:
        - Follow existing repository conventions and add focused unit tests.
        - Never touch forbiddenPaths or files outside allowedPaths.
    capabilities:
      tools:
        allow: [read_file, write_file, edit_file, search, glob, shell_test]
        deny: [web_fetch]
      mcpServers:
        allow: []
        deny: []
      skills: []
      directories:
        read: ["**"]
        write: ["src/**", "tests/**"]
        deny: [".env*", "holdout/**"]

  reviewer:
    primary:
      provider: local-claude
      reasoningEffort: high
    fallback:
      - provider: local-agy
        reasoningEffort: high
      - provider: local-codex
        reasoningEffort: high
    persona:
      title: Independent Staff Code Reviewer
      background: >
        Conducts adversarial, evidence-based review of diffs, contracts, edge
        cases, and verification outputs without mutating repository files.
      instructions:
        - Verify every WorkOrder requirement against actual diff and check logs.
        - Reject shortcuts, hidden regressions, or out-of-scope modifications.
    capabilities:
      tools:
        allow: [read_file, search, glob]
        deny: [write_file, edit_file, shell_write]
      mcpServers:
        allow: []
        deny: []
      skills: []
      directories:
        read: ["**"]
        write: []
        deny: [".env*"]

# Register factory-wide capabilities (including tools produced by projects in this factory):
# sharedCapabilities:
#   - id: browser-automation
#     kind: mcp
#     description: Browser & desktop automation capability
#     providedByProject: aap
#     mcpServer: aap
sharedCapabilities: []

defaults:
  maxRepairRounds: 2
  escalateAfterSameCause: 2
  stepTimeoutSec: 300
  maxTotalMinutes: 20
  cleanupWorktreeOnPass: false
`;
}

function renderMinimalFactoryYaml(opts: {
  name: string;
  description: string;
  transportMode: TransportMode;
}): string {
  const safeName = JSON.stringify(opts.name);
  const safeDesc = JSON.stringify(opts.description);
  return `apiVersion: software-factory/v1
kind: FactoryConfig
metadata:
  name: ${safeName}
  description: ${safeDesc}

runtime:
  runsDir: ./runs
  ledgerPath: ./ledger/runs.jsonl
  transportMode: ${opts.transportMode}
  silentExecMode: auto

providers:
  mock-local:
    kind: mock

roles:
  planner:
    primary: mock-local
  builder:
    primary: mock-local
  reviewer:
    primary: mock-local

sharedCapabilities: []

defaults:
  maxRepairRounds: 2
  escalateAfterSameCause: 2
  stepTimeoutSec: 120
  maxTotalMinutes: 15
  cleanupWorktreeOnPass: false
`;
}

export const DEFAULT_OFFICIAL_PRESET_ID = "software-dev";

const BUILTIN_PRESETS: Record<string, BuiltinFactoryPreset> = {
  "software-dev": {
    summary: {
      id: "software-dev",
      name: "Official Software R&D Factory",
      description:
        "Official editable software engineering factory preset (AetherDesk A2A Hub default, planner/builder/reviewer roles, feature-dev/bugfix/release pipelines).",
      defaultTransportMode: "aether-hub",
      pipelines: ["feature-dev", "bugfix", "release"],
      tags: ["official", "software-dev", "default"],
    },
    render(opts) {
      const transportMode = opts.transportMode ?? "aether-hub";
      return {
        presetId: "software-dev",
        factoryYaml: renderSoftwareDevFactoryYaml({
          name: opts.name?.trim() || opts.factoryId,
          description:
            opts.description?.trim() ||
            "Official Software R&D Factory (editable copy of the software-dev preset)",
          transportMode,
        }),
        pipelines: {
          "feature-dev": FEATURE_DEV_PIPELINE_YAML,
          bugfix: BUGFIX_PIPELINE_YAML,
          release: RELEASE_PIPELINE_YAML,
        },
      };
    },
  },
  "software-dev-local": {
    summary: {
      id: "software-dev-local",
      name: "Official Software R&D Factory (Local CLI)",
      description:
        "Official editable software engineering factory preset configured for direct local CLIs (agy/codex/claude) without AetherDesk Hub.",
      defaultTransportMode: "local-only",
      pipelines: ["feature-dev", "bugfix", "release"],
      tags: ["official", "software-dev", "local-only"],
    },
    render(opts) {
      const transportMode = opts.transportMode ?? "local-only";
      return {
        presetId: "software-dev-local",
        factoryYaml: renderSoftwareDevFactoryYaml({
          name: opts.name?.trim() || opts.factoryId,
          description:
            opts.description?.trim() ||
            "Official Software R&D Factory — Direct Local CLI Track (editable copy)",
          transportMode,
        }),
        pipelines: {
          "feature-dev": FEATURE_DEV_PIPELINE_YAML,
          bugfix: BUGFIX_PIPELINE_YAML,
          release: RELEASE_PIPELINE_YAML,
        },
      };
    },
  },
  minimal: {
    summary: {
      id: "minimal",
      name: "Minimal Factory Skeleton",
      description:
        "Lightweight starter factory with mock-local provider and feature-dev pipeline for testing or custom builds.",
      defaultTransportMode: "local-only",
      pipelines: ["feature-dev"],
      tags: ["official", "minimal"],
    },
    render(opts) {
      const transportMode = opts.transportMode ?? "local-only";
      return {
        presetId: "minimal",
        factoryYaml: renderMinimalFactoryYaml({
          name: opts.name?.trim() || opts.factoryId,
          description: opts.description?.trim() || "Minimal custom Software Factory",
          transportMode,
        }),
        pipelines: {
          "feature-dev": FEATURE_DEV_PIPELINE_YAML,
        },
      };
    },
  },
};

export function listBuiltinPresets(): FactoryPresetSummary[] {
  return Object.values(BUILTIN_PRESETS).map((p) => p.summary);
}

export function getBuiltinPreset(presetId: string): BuiltinFactoryPreset | undefined {
  return BUILTIN_PRESETS[presetId.trim()];
}
