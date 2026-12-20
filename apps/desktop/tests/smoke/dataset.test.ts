// @vitest-environment node
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  DATASET_SCHEMA,
  DEFAULT_LOG_LINES,
  DEFAULT_SEED,
  buildFiles,
  generateDataset,
} from "../../scripts/generate-dataset.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "phq-m1-07-dataset-"));
  tempDirs.push(dir);
  return dir;
}

function listFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (directory: string, prefix: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        visit(path.join(directory, entry.name), relative);
      } else {
        files.push(relative);
      }
    }
  };
  visit(root, "");
  return files.sort();
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("synthetic dataset generator", () => {
  it("produces byte-identical output for the same seed", () => {
    const first = generateDataset({ outDir: makeTempDir(), logLines: 500, traceEvents: 200 });
    const second = generateDataset({ outDir: makeTempDir(), logLines: 500, traceEvents: 200 });

    expect(first.manifest).toEqual(second.manifest);
    expect(first.manifestSha256).toBe(second.manifestSha256);
    expect(first.manifest.seed).toBe(DEFAULT_SEED);
    expect(first.manifest.schema).toBe(DATASET_SCHEMA);
  });

  it("changes content but not counts when the seed changes", () => {
    const first = buildFiles({ seed: 1, logLines: 200, traceEvents: 50 });
    const second = buildFiles({ seed: 2, logLines: 200, traceEvents: 50 });

    expect(first.counts).toEqual(second.counts);
    const firstLog = first.files.find((file) => file.path.startsWith("logs/"));
    const secondLog = second.files.find((file) => file.path.startsWith("logs/"));
    expect(firstLog?.content).not.toBe(secondLog?.content);
    expect(firstLog?.content.split("\n").filter((line) => line !== "").length).toBe(200);
  });

  it("writes a manifest whose hashes and sizes match the files on disk", () => {
    const outDir = makeTempDir();
    const { manifest } = generateDataset({
      outDir,
      logLines: 300,
      traceEvents: 1200,
    });

    const expected = listFiles(outDir).filter((file) => file !== "manifest.json");
    expect(manifest.files.map((file) => file.path)).toEqual(expected);
    for (const file of manifest.files) {
      const content = readFileSync(path.join(outDir, file.path), "utf8");
      expect(statSync(path.join(outDir, file.path)).size).toBe(file.bytes);
      expect(createHash("sha256").update(content, "utf8").digest("hex")).toBe(file.sha256);
    }
  });

  it("defaults to 50000 synthetic log lines with sequential cursors", () => {
    const outDir = makeTempDir();
    const { manifest } = generateDataset({ outDir });

    expect(manifest.counts.logLines).toBe(DEFAULT_LOG_LINES);
    const lines = readFileSync(path.join(outDir, "logs/session-0001.log.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line !== "");
    expect(lines.length).toBe(DEFAULT_LOG_LINES);
    const first = JSON.parse(lines[0] ?? "{}") as { seq?: number; text?: string };
    const last = JSON.parse(lines[lines.length - 1] ?? "{}") as { seq?: number };
    expect(first.seq).toBe(1);
    expect(last.seq).toBe(DEFAULT_LOG_LINES);
    expect(first.text).toContain("synthetic log line");
  });

  it("never leaks personal paths or the current user name", () => {
    const outDir = makeTempDir();
    generateDataset({ outDir, logLines: 200, traceEvents: 100 });
    const userName = os.userInfo().username;
    const forbidden = [
      /[A-Za-z]:[\\/]/,
      /\/Users\//i,
      /\/home\//i,
      /\b(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/,
    ];
    for (const relative of listFiles(outDir)) {
      const content = readFileSync(path.join(outDir, relative), "utf8");
      for (const pattern of forbidden) {
        expect(content, `${relative} must not match ${pattern.source}`).not.toMatch(pattern);
      }
      if (userName.length >= 4) {
        expect(content.includes(userName), `${relative} must not contain the user name`).toBe(false);
      }
    }
  });

  it("refuses to write inside a git working tree", () => {
    expect(() => generateDataset({ outDir: path.join(REPO_ROOT, "apps/desktop") })).toThrow(
      /git working tree/,
    );
    expect(() => generateDataset({ outDir: "" })).toThrow(/outDir is required/);
    expect(() => buildFiles({ logLines: 0 })).toThrow(/logLines/);
  });
});
