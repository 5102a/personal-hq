import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type {
  ConcreteReasoningEffort,
  ExecutionTargetConfig,
  LocalCliProviderConfig,
  ResolvedRoleContext,
} from "../types.js";

export type CompiledStage = "plan" | "build" | "review";

export interface CompiledCliInvocation {
  target: "agy" | "codex" | "claude" | "custom";
  command: string;
  args: string[];
  stdinPrompt: boolean;
  /** Optional output file path (used by codex `-o <file>`). */
  outputFilePath?: string;
  /** Generated ephemeral helper files (agents JSON, JSON schema, settings JSON). */
  generatedArtifacts: string[];
  /** Human-readable summary of how canonical role constraints were mapped to native flags. */
  appliedMappings: string[];
}

const CANONICAL_TO_CLAUDE_TOOL: Record<string, string> = {
  read_file: "Read",
  write_file: "Write",
  edit_file: "Edit",
  search: "Grep",
  glob: "Glob",
  shell: "Bash",
  shell_test: "Bash",
  shell_write: "Bash",
  web_search: "WebSearch",
  web_fetch: "WebFetch",
};

function mapClaudeTools(canonicalTools: string[], mcpServers: string[]): string[] {
  const out = new Set<string>();
  for (const t of canonicalTools) {
    out.add(CANONICAL_TO_CLAUDE_TOOL[t] ?? t);
  }
  for (const mcp of mcpServers) {
    out.add(`mcp__${mcp}__*`);
  }
  return Array.from(out);
}

export function buildDeveloperInstructions(role: ResolvedRoleContext): string {
  const lines: string[] = [];
  if (role.persona) {
    lines.push(`Role: ${role.persona.title} (${role.roleName})`);
    if (role.persona.background) lines.push(role.persona.background.trim());
    if (role.persona.instructions?.length) {
      lines.push("Operating Instructions:");
      for (const inst of role.persona.instructions) {
        lines.push(`- ${inst}`);
      }
    }
  } else {
    lines.push(`Role: ${role.roleName}`);
  }

  const cap = role.capabilities;
  if (cap.toolsAllow.length) lines.push(`Allowed Tools: ${cap.toolsAllow.join(", ")}`);
  if (cap.toolsDeny.length) lines.push(`Forbidden Tools: ${cap.toolsDeny.join(", ")}`);
  if (cap.mcpAllow.length) lines.push(`Allowed MCP Servers: ${cap.mcpAllow.join(", ")}`);
  if (cap.mcpDeny.length) lines.push(`Forbidden MCP Servers: ${cap.mcpDeny.join(", ")}`);
  if (cap.readDirs.length) lines.push(`Readable Directories: ${cap.readDirs.join(", ")}`);
  if (cap.writeDirs.length) lines.push(`Writable Directories: ${cap.writeDirs.join(", ")}`);
  if (cap.denyDirs.length) lines.push(`Forbidden Directories: ${cap.denyDirs.join(", ")}`);
  if (cap.skills.length) {
    lines.push(
      `Skills: ${cap.skills.map((s) => (s.path ? `${s.name} (${s.path})` : s.name)).join(", ")}`
    );
  }
  return lines.join("\n");
}

function extractExtraConcreteDirs(dirs: string[], worktreePath: string): string[] {
  const extras: string[] = [];
  const rootResolved = path.resolve(worktreePath).toLowerCase();
  for (const d of dirs) {
    if (d.includes("*") || d.includes("?")) continue;
    const resolved = path.isAbsolute(d) ? path.resolve(d) : path.resolve(worktreePath, d);
    if (
      resolved.toLowerCase() !== rootResolved &&
      !resolved.toLowerCase().startsWith(rootResolved + path.sep) &&
      fs.existsSync(resolved)
    ) {
      extras.push(resolved);
    }
  }
  return Array.from(new Set(extras));
}

export const CODEX_PATCH_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "operations"],
  properties: {
    summary: { type: "string" },
    operations: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["action", "path", "content"],
        properties: {
          action: { type: "string", enum: ["write"] },
          path: { type: "string" },
          content: { type: "string" },
        },
      },
    },
  },
} as const;

// Parse complete flags and their values. Unknown config overrides can change the sandbox.
export function codexPatchConfigIssue(provider: {
  kind?: unknown; preset?: unknown; codexBuildMode?: unknown; extraArgs?: unknown;
}): string | undefined {
  if (provider.codexBuildMode === undefined) return;
  if (provider.kind !== "local-cli" || provider.preset !== "codex" || provider.codexBuildMode !== "patch") {
    return "codexBuildMode";
  }
  const args = provider.extraArgs;
  if (args === undefined) return;
  if (!Array.isArray(args)) return "extraArgs";
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--ignore-user-config" || flag === "--json") continue;
    const value = args[++i];
    if (flag === "--disable" && (value === "shell_tool" || value === "multi_agent")) continue;
    if (flag === "--enable" && value === "respect_system_proxy") continue;
    if (flag === "-c" && value === 'windows.sandbox="elevated"') continue;
    return "extraArgs";
  }
}

function writeStageSchema(
  stage: CompiledStage, artifactsDir: string, planSchema?: object, patch = false
): string | undefined {
  if (stage === "build" && !patch) return undefined;
  fs.mkdirSync(artifactsDir, { recursive: true });
  const schemaPath = path.join(artifactsDir, `${stage}-output.schema.json`);
  const schema = stage === "build" ? CODEX_PATCH_SCHEMA :
    stage === "plan"
      ? planSchema ?? {
          type: "object",
          required: ["summary", "steps", "plannedFiles", "risks"],
          additionalProperties: false,
          properties: {
            summary: { type: "string" },
            steps: { type: "array", items: { type: "string" } },
            plannedFiles: { type: "array", items: { type: "string" } },
            risks: { type: "array", items: { type: "string" } },
          },
        }
      : {
          type: "object",
          required: ["approved", "summary", "blockers", "suggestions"],
          additionalProperties: false,
          properties: {
            approved: { type: "boolean" },
            summary: { type: "string" },
            blockers: { type: "array", items: { type: "string" } },
            suggestions: { type: "array", items: { type: "string" } },
          },
        };
  fs.writeFileSync(schemaPath, JSON.stringify(schema, null, 2) + "\n", "utf8");
  return schemaPath;
}

function normalizeCodexEffort(effort: ConcreteReasoningEffort): string {
  if (effort === "none" || effort === "minimal") return "low";
  if (effort === "max") return "xhigh";
  return effort;
}

function normalizeClaudeEffort(effort: ConcreteReasoningEffort): string {
  if (effort === "none" || effort === "minimal") return "low";
  return effort;
}

/**
 * Compiles a canonical Software Factory RoleProfile into native CLI arguments
 * and ephemeral config files for Antigravity (`agy`), Codex (`codex`), or Claude Code (`claude`).
 */
export function compileRoleForLocalCli(opts: {
  provider: LocalCliProviderConfig;
  role: ResolvedRoleContext;
  stage: CompiledStage;
  worktreePath: string;
  artifactsDir: string;
  planSchema?: object;
  execution?: ExecutionTargetConfig;
}): CompiledCliInvocation {
  const { provider, role, stage, worktreePath, artifactsDir, execution } = opts;
  const issue = codexPatchConfigIssue(provider);
  if (issue) throw new Error("Invalid Codex patch configuration: " + issue);
  const patch = provider.codexBuildMode === "patch";
  const effectiveModel = execution?.model?.trim() || provider.model?.trim() || undefined;
  const effectiveEffort: ConcreteReasoningEffort | undefined =
    execution?.reasoningEffort ??
    (provider.reasoningEffort && provider.reasoningEffort !== "auto"
      ? provider.reasoningEffort
      : undefined);
  fs.mkdirSync(artifactsDir, { recursive: true });
  const generatedArtifacts: string[] = [];
  const appliedMappings: string[] = [];
  const isReadOnlyStage = stage === "plan" || stage === "review";
  const schemaPath = writeStageSchema(stage, artifactsDir, opts.planSchema, patch);
  if (schemaPath) generatedArtifacts.push(schemaPath);

  const extraDirs = patch ? [] : extractExtraConcreteDirs(
    [...role.capabilities.readDirs, ...role.capabilities.writeDirs],
    worktreePath
  );

  if (provider.preset === "agy") {
    const command = provider.command?.trim() || "agy";
    const mode = isReadOnlyStage ? "plan" : (provider.agyBuildMode ?? "accept-edits");
    // agy.exe reads prompt cleanly from stdin when invoked without a positional -p value
    // (placing -p before --mode would swallow '--mode' as the prompt string).
    const args: string[] = [
      "--mode",
      mode,
      "--output-format",
      "json",
      "--dangerously-skip-permissions",
    ];
    appliedMappings.push(`agy:--mode=${mode}`, "agy:headless-auto-approve");

    if (effectiveModel) {
      args.push("--model", effectiveModel);
      appliedMappings.push(`agy:--model=${effectiveModel}`);
    }
    if (effectiveEffort) {
      args.push("--effort", effectiveEffort);
      appliedMappings.push(`agy:--effort=${effectiveEffort}`);
    }

    if (role.capabilities.toolsAllow.length > 0 || role.capabilities.toolsDeny.length > 0) {
      const settingsFile = path.join(artifactsDir, `agy-${stage}-settings.json`);
      const agySettings = {
        permissions: {
          ...(role.capabilities.toolsAllow.length ? { allow: role.capabilities.toolsAllow } : {}),
          ...(role.capabilities.toolsDeny.length ? { deny: role.capabilities.toolsDeny } : {}),
        },
      };
      fs.writeFileSync(settingsFile, JSON.stringify(agySettings, null, 2) + "\n", "utf8");
      generatedArtifacts.push(settingsFile);
      args.push("--settings", settingsFile);
      appliedMappings.push(`agy:--settings=${path.basename(settingsFile)}`);
    }

    if (role.nativeAgent) {
      args.push("--agent", role.nativeAgent);
      appliedMappings.push(`agy:--agent=${role.nativeAgent}`);
    }
    if (schemaPath) {
      args.push("--json-schema", schemaPath);
      appliedMappings.push(`agy:--json-schema=${path.basename(schemaPath)}`);
    }
    for (const dir of extraDirs) {
      args.push("--add-dir", dir);
      appliedMappings.push(`agy:--add-dir=${dir}`);
    }
    if (provider.extraArgs?.length) {
      args.push(...provider.extraArgs);
    }

    return {
      target: "agy",
      command,
      args,
      stdinPrompt: true,
      generatedArtifacts,
      appliedMappings,
    };
  }

  if (provider.preset === "codex") {
    const command = provider.command?.trim() || "codex";
    const sandbox = patch || isReadOnlyStage ? "read-only" : (provider.codexBuildSandbox ?? "workspace-write");
    // Never replay the last message of a previous patch attempt.
    const suffix = patch && stage === "build" ? `-${randomUUID()}` : "";
    const outFile = path.join(artifactsDir, `codex-${stage}-last-message${suffix}.txt`);
    generatedArtifacts.push(outFile);

    const args: string[] = [
      "exec",
      "-",
      "-C",
      worktreePath,
      "-s",
      sandbox,
      "--ephemeral",
      ...(!provider.extraArgs?.includes("--json") ? ["--json"] : []),
      "--skip-git-repo-check",
      "-o",
      outFile,
    ];
    appliedMappings.push(`codex:-s=${sandbox}`, "codex:--ephemeral");

    if (effectiveModel) {
      args.push("--model", effectiveModel);
      appliedMappings.push(`codex:--model=${effectiveModel}`);
    }
    if (effectiveEffort) {
      const codexEffort = normalizeCodexEffort(effectiveEffort);
      args.push("-c", `model_reasoning_effort=${codexEffort}`);
      appliedMappings.push(`codex:model_reasoning_effort=${codexEffort}`);
    }

    if (schemaPath) {
      args.push("--output-schema", schemaPath);
      appliedMappings.push(`codex:--output-schema=${path.basename(schemaPath)}`);
    }
    for (const dir of extraDirs) {
      args.push("--add-dir", dir);
      appliedMappings.push(`codex:--add-dir=${dir}`);
    }
    for (const deniedMcp of role.capabilities.mcpDeny) {
      args.push("-c", `mcp_servers.${deniedMcp}.enabled=false`);
      appliedMappings.push(`codex:disable-mcp=${deniedMcp}`);
    }
    if (provider.extraArgs?.length) {
      args.push(...provider.extraArgs);
    }

    return {
      target: "codex",
      command,
      args,
      stdinPrompt: true,
      outputFilePath: outFile,
      generatedArtifacts,
      appliedMappings,
    };
  }

  if (provider.preset === "claude") {
    const command = provider.command?.trim() || "claude";
    const devPrompt = buildDeveloperInstructions(role);
    const agentSlug = role.nativeAgent || `sf-${role.roleName}`;
    const agentsFile = path.join(artifactsDir, `claude-${stage}-agents.json`);
    const claudeAllowed = mapClaudeTools(role.capabilities.toolsAllow, role.capabilities.mcpAllow);
    const claudeDenied = mapClaudeTools(role.capabilities.toolsDeny, role.capabilities.mcpDeny);

    const agentsPayload: Record<string, Record<string, unknown>> = {
      [agentSlug]: {
        description: role.persona?.title ?? `Software Factory ${role.roleName}`,
        prompt: devPrompt,
        ...(claudeAllowed.length ? { tools: claudeAllowed } : {}),
        ...(claudeDenied.length ? { disallowedTools: claudeDenied } : {}),
      },
    };
    fs.writeFileSync(agentsFile, JSON.stringify(agentsPayload, null, 2) + "\n", "utf8");
    generatedArtifacts.push(agentsFile);

    const args: string[] = ["-p", "--agents", agentsFile, "--agent", agentSlug];
    appliedMappings.push(`claude:--agents=${path.basename(agentsFile)}`, `claude:--agent=${agentSlug}`);

    if (effectiveModel) {
      args.push("--model", effectiveModel);
      appliedMappings.push(`claude:--model=${effectiveModel}`);
    }
    if (effectiveEffort) {
      const claudeEffort = normalizeClaudeEffort(effectiveEffort);
      args.push("--effort", claudeEffort);
      appliedMappings.push(`claude:--effort=${claudeEffort}`);
    }

    if (claudeAllowed.length > 0) {
      args.push("--allowed-tools", claudeAllowed.join(","));
      appliedMappings.push(`claude:--allowed-tools=${claudeAllowed.join(",")}`);
    }
    if (claudeDenied.length > 0) {
      args.push("--disallowed-tools", claudeDenied.join(","));
      appliedMappings.push(`claude:--disallowed-tools=${claudeDenied.join(",")}`);
    }
    for (const dir of extraDirs) {
      args.push("--add-dir", dir);
      appliedMappings.push(`claude:--add-dir=${dir}`);
    }
    if (provider.extraArgs?.length) {
      args.push(...provider.extraArgs);
    }

    return {
      target: "claude",
      command,
      args,
      stdinPrompt: true,
      generatedArtifacts,
      appliedMappings,
    };
  }

  // preset === "custom"
  return {
    target: "custom",
    command: provider.command!,
    args: [...(provider.args ?? []), ...(provider.extraArgs ?? [])],
    stdinPrompt: provider.stdinPrompt ?? true,
    generatedArtifacts,
    appliedMappings: ["custom:raw-args"],
  };
}

export function buildA2aRoleMetadata(
  role: ResolvedRoleContext,
  stage: CompiledStage,
  execution?: ExecutionTargetConfig
): Record<string, unknown> {
  return {
    softwareFactoryStage: stage,
    roleName: role.roleName,
    nativeAgent: role.nativeAgent ?? null,
    ...(execution?.model ? { model: execution.model } : {}),
    ...(execution?.reasoningEffort ? { reasoningEffort: execution.reasoningEffort } : {}),
    ...(execution?.model || execution?.reasoningEffort
      ? {
          executionConfig: {
            ...(execution.model ? { model: execution.model } : {}),
            ...(execution.reasoningEffort ? { reasoningEffort: execution.reasoningEffort } : {}),
          },
        }
      : {}),
    persona: role.persona ?? null,
    capabilities: role.capabilities,
  };
}
