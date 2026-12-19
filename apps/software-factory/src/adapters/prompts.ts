import fs from "node:fs";
import { snapshotFile } from "../workspace/snapshot-file.js";
import type { ResolvedRoleContext, WorkOrder } from "../types.js";
import type { BuildRequest, PlanRequest, ReviewRequest, SanitizedWorkOrderView } from "./types.js";

export function toSanitizedSpecView(spec: WorkOrder): SanitizedWorkOrderView {
  return {
    id: spec.metadata.id,
    title: spec.metadata.title,
    riskLevel: spec.metadata.riskLevel,
    intent: {
      goal: spec.intent.goal,
      requirements: [...spec.intent.requirements],
      nonGoals: spec.intent.nonGoals ? [...spec.intent.nonGoals] : undefined,
      contextFiles: spec.intent.contextFiles ? [...spec.intent.contextFiles] : undefined,
    },
    scope: {
      allowedPaths: [...spec.scope.allowedPaths],
      forbiddenPaths: spec.scope.forbiddenPaths ? [...spec.scope.forbiddenPaths] : undefined,
    },
    deterministicCheckNames: (spec.gates.deterministic ?? []).map((c) => c.name),
  };
}

export function loadContextSnippets(
  worktreePath: string,
  contextFiles: string[] | undefined,
  maxCharsPerFile = 8000
): Array<{ path: string; content: string }> {
  if (!contextFiles || contextFiles.length === 0) return [];
  const snippets: Array<{ path: string; content: string }> = [];
  for (const rel of contextFiles) {
    const source = snapshotFile(worktreePath, rel.replace(/^\.\//, ""));
    if (!source) continue;
    let { content } = source;
    if (content.length > maxCharsPerFile) {
      content = `${content.slice(0, maxCharsPerFile)}\n... [truncated]`;
    }
    snippets.push({ path: rel, content });
  }
  return snippets;
}

export function renderRoleSection(role?: ResolvedRoleContext, maxSkillChars = 6000): string[] {
  if (!role) return [];
  const lines: string[] = ["=== ROLE PROFILE ===", `Role: ${role.roleName}`];
  if (role.persona) {
    lines.push(`Title: ${role.persona.title}`);
    if (role.persona.background) {
      lines.push(`Background: ${role.persona.background.trim()}`);
    }
    if (role.persona.instructions?.length) {
      lines.push("Role Instructions:", ...role.persona.instructions.map((i) => `- ${i}`));
    }
  }

  const cap = role.capabilities;
  if (cap.toolsAllow.length) lines.push(`Allowed Tools: ${cap.toolsAllow.join(", ")}`);
  if (cap.toolsDeny.length) lines.push(`Forbidden Tools: ${cap.toolsDeny.join(", ")}`);
  if (cap.mcpAllow.length) lines.push(`Allowed MCP Servers: ${cap.mcpAllow.join(", ")}`);
  if (cap.mcpDeny.length) lines.push(`Forbidden MCP Servers: ${cap.mcpDeny.join(", ")}`);
  if (cap.readDirs.length) lines.push(`Role Readable Directories: ${cap.readDirs.join(", ")}`);
  if (cap.writeDirs.length) lines.push(`Role Writable Directories: ${cap.writeDirs.join(", ")}`);
  if (cap.denyDirs.length) lines.push(`Role Forbidden Directories: ${cap.denyDirs.join(", ")}`);

  if (cap.skills.length > 0) {
    lines.push("Assigned Skills:");
    for (const skill of cap.skills) {
      lines.push(
        `- ${skill.name}${skill.description ? `: ${skill.description}` : ""}${skill.path ? ` (${skill.path})` : ""}`
      );
      if (skill.path && skill.injectContent !== false && fs.existsSync(skill.path)) {
        try {
          let content = fs.readFileSync(skill.path, "utf8").trim();
          if (content.length > maxSkillChars) {
            content = `${content.slice(0, maxSkillChars)}\n... [skill truncated]`;
          }
          lines.push(`--- SKILL:${skill.name} ---`, content, `--- END SKILL:${skill.name} ---`);
        } catch {
          // ignore unreadable skill path
        }
      }
    }
  }
  lines.push("=== END ROLE PROFILE ===", "");
  return lines;
}

export function buildPlanPrompt(req: PlanRequest): string {
  const sections: string[] = [
    ...renderRoleSection(req.role),
    "You are the PLANNER in a declarative Software Factory.",
    "Produce a minimal, concrete execution plan strictly inside the declared allowedPaths.",
    "",
    "Return ONLY valid JSON matching this schema:",
    '{"summary":"string","steps":["string"],"plannedFiles":["relative/path"],"risks":["string"]}',
    "",
    ...renderOrder(req),
  ];
  return sections.join("\n");
}

function renderOrder(req: PlanRequest): string[] {
  const sections = [
    `WorkOrder ID: ${req.specView.id}`,
    `Title: ${req.specView.title}`,
    `RiskLevel: ${req.specView.riskLevel}`,
    `Goal: ${req.specView.intent.goal}`,
    "Requirements:",
    ...req.specView.intent.requirements.map((r) => `- ${r}`),
  ];

  if (req.specView.intent.nonGoals?.length) {
    sections.push("Non-Goals:", ...req.specView.intent.nonGoals.map((n) => `- ${n}`));
  }

  sections.push(
    "Allowed Paths:",
    ...req.specView.scope.allowedPaths.map((p) => `- ${p}`),
    "Forbidden Paths:",
    ...(req.specView.scope.forbiddenPaths ?? []).map((p) => `- ${p}`)
  );

  if (req.contextSnippets.length > 0) {
    sections.push("", "Context Files:");
    for (const s of req.contextSnippets) {
      sections.push(`--- ${s.path} ---`, s.content);
    }
  }

  return sections;
}

export function buildGoalPrompt(req: BuildRequest, structuredPatchProtocol: boolean, writeOnly = false): string {
  const sections = [
    ...renderRoleSection(req.role),
    "Complete the entire WorkOrder within your role. Change only allowed paths and never touch forbidden paths.",
    "Plan, implement and test the solution internally using only permitted tools.",
    "Leave independent verification to the factory.",
    "",
    ...renderOrder(req),
  ];
  appendFeedback(sections, req);
  if (structuredPatchProtocol) {
    sections.push("", "Do not edit files directly. Do not commit or push. Return a patch for the factory to apply.");
  }
  return finishImplementationPrompt(sections, structuredPatchProtocol, writeOnly);
}

export function buildBuildPrompt(req: BuildRequest, structuredPatchProtocol: boolean, writeOnly = false): string {
  const sections: string[] = [
    ...renderRoleSection(req.role),
    `You are the BUILDER in a declarative Software Factory (round ${req.round}).`,
    "Implement the WorkOrder cleanly, strictly inside allowedPaths and never touching forbiddenPaths.",
    "Use project test entry points with bounded workers and single-run mode. Never launch a forking test runner through node -e or patch network probes to bypass sandbox errors. Report blocked checks.",
    "",
    `WorkOrder ID: ${req.specView.id}`,
    `Title: ${req.specView.title}`,
    `Goal: ${req.specView.intent.goal}`,
    "Requirements:",
    ...req.specView.intent.requirements.map((r) => `- ${r}`),
    ...(writeOnly && req.specView.intent.nonGoals?.length
      ? ["Non-Goals:", ...req.specView.intent.nonGoals.map((n) => `- ${n}`)]
      : []),
    "",
    `Plan Summary: ${req.plan.summary}`,
    "Plan Steps:",
    ...req.plan.steps.map((s, idx) => `${idx + 1}. ${s}`),
    "",
    "Allowed Paths:",
    ...req.specView.scope.allowedPaths.map((p) => `- ${p}`),
    "Forbidden Paths:",
    ...(req.specView.scope.forbiddenPaths ?? []).map((p) => `- ${p}`),
  ];

  appendFeedback(sections, req);

  if (req.contextSnippets.length > 0) {
    sections.push("", "Context Files:");
    for (const s of req.contextSnippets) {
      sections.push(`--- ${s.path} ---`, s.content);
    }
  }

  return finishImplementationPrompt(sections, structuredPatchProtocol, writeOnly);
}

function appendFeedback(sections: string[], req: BuildRequest): void {
  if (req.repairFeedback) {
    sections.push(
      "",
      "PREVIOUS VERIFICATION FAILED. Fix the root cause based on these symptoms:",
      req.repairFeedback
    );
  }
}

function finishImplementationPrompt(sections: string[], structuredPatchProtocol: boolean, writeOnly: boolean): string {
  if (structuredPatchProtocol && writeOnly) {
    sections.push(
      "",
      "Do not edit files directly, commit or push. The factory applies the patch.",
      "Return ONLY valid JSON with a non-empty summary and one write per changed file.",
      "Use relative paths with forward slashes and full file contents.",
      '{"summary":"string","operations":[{"action":"write","path":"relative/path","content":"full file content"}]}'
    );
  } else if (structuredPatchProtocol) {
    sections.push(
      "",
      "Return ONLY valid JSON matching this schema:",
      '{"summary":"string","operations":[{"action":"write"|"replace"|"delete","path":"relative/path","content":"full file content for write","target":"exact target for replace","replacement":"replacement text for replace"}]}'
    );
  } else {
    sections.push(
      "",
      "Edit files directly in the current working directory (isolated git worktree). Do not commit, push, or modify files outside allowedPaths."
    );
  }

  return sections.join("\n");
}

export function buildReviewPrompt(req: ReviewRequest): string {
  const checksSummary = req.checks
    .map(
      (c) =>
        `- [${c.passed ? "PASS" : "FAIL"}] (${c.layer}) ${c.name} (exit=${c.exitCode}, ${c.durationMs}ms): ${c.sanitizedSymptom}`
    )
    .join("\n");

  return [
    ...renderRoleSection(req.role),
    "You are an independent read-only REVIEWER in a declarative Software Factory.",
    "Verify whether the diff satisfies the WorkOrder requirements without regressions, scope violations, or shortcuts.",
    "",
    "Return a single JSON object with exactly four fields: approved (boolean), summary (string), blockers and suggestions (arrays of strings).",
    "Use a literal boolean for approved. Reject if evidence is insufficient or blockers is nonempty.",
    "",
    `WorkOrder: ${req.specView.id} — ${req.specView.title}`,
    `Goal: ${req.specView.intent.goal}`,
    "Requirements:",
    ...req.specView.intent.requirements.map((r) => `- ${r}`),
    "",
    ...(req.evidence ? [
      "Use only this current attempt. No history, tools, shared paths or prior rounds.",
      "Start each code blocker with CODE [id] citing the changed file or diff. Use PROCESS [id] for other refusals.",
      "Copy the exact reference id from the table. Never invent references. Decline if proof is insufficient.",
      "Scope: " + JSON.stringify(req.specView.scope),
      "Non-goals: " + JSON.stringify(req.specView.intent.nonGoals ?? []),
      "Review binding: " + JSON.stringify(req.evidence.binding),
      "Evidence table: " + JSON.stringify(req.evidence.references),
      "Snapshot files: " + JSON.stringify(req.evidence.files),
    ] : []),
    `Changed Files: ${req.changedFiles.join(", ") || "(none)"}`,
    "",
    "Verification Results:",
    checksSummary || "(none)",
    "",
    "Git Diff:",
    req.diff || "(empty diff)",
  ].join("\n");
}

export function extractJsonObject<T>(rawText: string): T {
  const trimmed = rawText.trim();
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch?.[1]?.trim() ?? trimmed;

  try {
    return JSON.parse(candidate) as T;
  } catch {
    const firstBrace = candidate.indexOf("{");
    const lastBrace = candidate.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as T;
    }
    throw new Error(`Model response did not contain valid JSON: ${trimmed.slice(0, 300)}`);
  }
}
