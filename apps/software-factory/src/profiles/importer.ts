import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { RoleCapabilities, RolePersona, RoleSkillRef } from "../types.js";

export interface ImportedNativeAgent {
  sourceFormat: "claude-md" | "claude-json" | "codex-toml";
  name?: string;
  persona?: RolePersona;
  capabilities?: RoleCapabilities;
}

function splitList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x).trim()).filter(Boolean);
  }
  if (typeof raw === "string") {
    return raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function parseFrontmatterMarkdown(raw: string): { meta: Record<string, unknown>; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { meta: {}, body: raw.trim() };
  }
  const meta = (parseYaml(match[1] ?? "") ?? {}) as Record<string, unknown>;
  const body = (match[2] ?? "").trim();
  return { meta, body };
}

/**
 * Lightweight TOML subset parser for Codex agent definitions (`*.toml`).
 * Supports top-level string/multiline-string keys, string arrays, and `[mcp_servers.<name>] enabled = false`.
 */
function parseCodexTomlSubset(raw: string): {
  name?: string;
  description?: string;
  instructions?: string;
  sandboxMode?: string;
  mcpDeny: string[];
  mcpAllow: string[];
} {
  const result: {
    name?: string;
    description?: string;
    instructions?: string;
    sandboxMode?: string;
    mcpDeny: string[];
    mcpAllow: string[];
  } = { mcpDeny: [], mcpAllow: [] };

  const multilineMatch = raw.match(
    /(?:developer_instructions|instructions)\s*=\s*"""([\s\S]*?)"""/
  );
  if (multilineMatch) {
    result.instructions = (multilineMatch[1] ?? "").trim();
  }

  let currentSection = "";
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const secMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      currentSection = secMatch[1]!.trim();
      continue;
    }

    const kvMatch = trimmed.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!kvMatch) continue;
    const key = kvMatch[1]!;
    const rawVal = kvMatch[2]!.trim().replace(/^["']|["']$/g, "");

    if (!currentSection) {
      if (key === "name") result.name = rawVal;
      if (key === "description") result.description = rawVal;
      if ((key === "developer_instructions" || key === "instructions") && !result.instructions) {
        result.instructions = rawVal;
      }
      if (key === "sandbox_mode") result.sandboxMode = rawVal;
    } else if (currentSection.startsWith("mcp_servers.")) {
      const serverName = currentSection.slice("mcp_servers.".length).replace(/^["']|["']$/g, "");
      if (key === "enabled") {
        if (rawVal === "false") result.mcpDeny.push(serverName);
        else if (rawVal === "true") result.mcpAllow.push(serverName);
      }
    }
  }

  return result;
}

/**
 * Imports an existing native Claude Code / Antigravity Markdown agent (`.md`),
 * Claude `--agents` JSON (`.json`), or Codex agent TOML (`.toml`) into the
 * factory's canonical Persona + Capabilities abstraction.
 */
export function importNativeAgentFile(filePath: string, preferredKey?: string): ImportedNativeAgent {
  const abs = path.resolve(filePath);
  const raw = fs.readFileSync(abs, "utf8");
  const ext = path.extname(abs).toLowerCase();

  if (ext === ".json") {
    const parsed = JSON.parse(raw) as Record<string, Record<string, unknown>>;
    const entry =
      (preferredKey && parsed[preferredKey]) ||
      (typeof parsed.prompt === "string" || typeof parsed.description === "string"
        ? (parsed as unknown as Record<string, unknown>)
        : Object.values(parsed)[0]);

    if (!entry || typeof entry !== "object") {
      throw new Error(`Invalid Claude agent JSON file: ${abs}`);
    }
    const toolsAllow = splitList(entry.tools);
    const toolsDeny = splitList(entry.disallowedTools);
    const mcpAllow = splitList(entry.mcpServers);
    const skills: RoleSkillRef[] = splitList(entry.skills).map((name) => ({ name }));

    return {
      sourceFormat: "claude-json",
      name: preferredKey ?? (typeof entry.name === "string" ? entry.name : undefined),
      persona: {
        title: String(entry.description ?? preferredKey ?? "Imported Claude Agent"),
        background: String(entry.prompt ?? entry.description ?? ""),
      },
      capabilities: {
        tools: toolsAllow.length || toolsDeny.length ? { allow: toolsAllow, deny: toolsDeny } : undefined,
        mcpServers: mcpAllow.length ? { allow: mcpAllow } : undefined,
        skills: skills.length ? skills : undefined,
      },
    };
  }

  if (ext === ".toml") {
    const parsed = parseCodexTomlSubset(raw);
    return {
      sourceFormat: "codex-toml",
      name: parsed.name,
      persona: {
        title: parsed.description ?? parsed.name ?? "Imported Codex Agent",
        background: parsed.instructions ?? parsed.description ?? "",
      },
      capabilities: {
        mcpServers:
          parsed.mcpAllow.length || parsed.mcpDeny.length
            ? { allow: parsed.mcpAllow, deny: parsed.mcpDeny }
            : undefined,
        directories:
          parsed.sandboxMode === "read-only" ? { write: [] } : undefined,
      },
    };
  }

  // Default: Claude Code / Antigravity Markdown frontmatter (.md)
  const { meta, body } = parseFrontmatterMarkdown(raw);
  const toolsAllow = splitList(meta.tools);
  const toolsDeny = splitList(meta.disallowedTools ?? meta.disallowed_tools);
  const mcpAllow = splitList(meta.mcpServers ?? meta.mcp_servers);
  const skills: RoleSkillRef[] = splitList(meta.skills).map((name) => ({ name }));

  return {
    sourceFormat: "claude-md",
    name: typeof meta.name === "string" ? meta.name : undefined,
    persona: {
      title: String(meta.description ?? meta.name ?? path.basename(abs, ext)),
      background: body || String(meta.description ?? ""),
    },
    capabilities: {
      tools: toolsAllow.length || toolsDeny.length ? { allow: toolsAllow, deny: toolsDeny } : undefined,
      mcpServers: mcpAllow.length ? { allow: mcpAllow } : undefined,
      skills: skills.length ? skills : undefined,
    },
  };
}
