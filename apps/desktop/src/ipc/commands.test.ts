/// <reference types="node" />
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { IPC_COMMAND_NAMES, MUTATION_IPC_COMMANDS } from "./commands";

// Resolved through `fileURLToPath` because the jsdom test environment replaces
// the global `URL`, which Node's `fs` then refuses to read.
const LIB_RS = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "src-tauri",
  "src",
  "lib.rs",
);

/**
 * Extracts the command identifiers of every `generate_handler![...]` block in
 * the Rust host. Comments are stripped first so prose cannot leak in.
 */
function registeredHandlerBlocks(source: string): string[][] {
  const marker = "generate_handler![";
  const blocks: string[][] = [];
  let index = source.indexOf(marker);
  while (index !== -1) {
    const start = index + marker.length;
    const end = source.indexOf("]", start);
    if (end === -1) {
      break;
    }
    const body = source.slice(start, end).replace(/\/\/[^\n]*/g, "");
    const names = body
      .split(",")
      .map((part) => part.trim())
      .filter((part) => /^[a-z][a-z0-9_]*$/.test(part));
    blocks.push(names);
    index = source.indexOf(marker, end);
  }
  return blocks;
}

function sameNames(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && [...left].sort().join(",") === [...right].sort().join(",");
}

describe("IPC command contract", () => {
  const source = readFileSync(LIB_RS, "utf8");
  const blocks = registeredHandlerBlocks(source);
  const contract = [...IPC_COMMAND_NAMES];

  it("finds the host handler registrations", () => {
    expect(blocks.length).toBeGreaterThan(0);
  });

  it("registers no command that the typed contract does not cover", () => {
    for (const names of blocks) {
      for (const name of names) {
        expect(contract, name).toContain(name);
      }
    }
  });

  it("declares every contract command in the production handler", () => {
    expect(blocks.some((names) => sameNames(names, contract))).toBe(true);
  });

  it("declares exactly the explicit confirmation/write commands as mutations", () => {
    expect(MUTATION_IPC_COMMANDS).toEqual([
      "sf_write_preflight",
      "sf_write_confirm",
      "pa_goal_revise_confirm",
      "pa_goal_proposal_confirm",
    ]);
    for (const name of MUTATION_IPC_COMMANDS) {
      expect(contract, name).toContain(name);
    }
    for (const readOnly of [
      "pa_goal_workspace",
      "pa_goal_draft",
      "pa_goal_proposal_preview",
      "pa_adjustment_execution",
      "pa_delivery_acceptance",
      "pa_outcome_progress",
      "pa_acceptance_rework",
      "pa_decision_inbox",
      "pa_change_briefing",
    ]) {
      expect(MUTATION_IPC_COMMANDS).not.toContain(readOnly);
    }
  });
});
