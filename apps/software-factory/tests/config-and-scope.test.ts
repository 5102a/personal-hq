import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  loadFactoryConfig,
  loadWorkOrder,
  validateFactoryConfig,
  validateWorkOrder,
} from "../src/config/loader.js";
import { applyFileOperations } from "../src/workspace/patch-applier.js";
import { evaluateScope } from "../src/workspace/scope.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..", "..");

describe("Declarative config & WorkOrder validation", () => {
  it("validates bundled factory.yaml and specs/example-greet.yaml", () => {
    const config = loadFactoryConfig(path.join(APP_ROOT, "factory.yaml"));
    assert.equal(config.metadata.name, "personal-hq-software-factory");
    assert.ok(config.providers["local-agy"]);
    assert.ok(config.providers["local-codex"]);
    assert.ok(config.providers["local-claude"]);
    assert.ok(config.providers["mac-claude"]);
    assert.ok(config.roles["mac-ios-builder"]);

    const spec = loadWorkOrder(path.join(APP_ROOT, "specs", "example-greet.yaml"), config);
    assert.equal(spec.metadata.id, "example-greet");
    assert.equal(spec.metadata.riskLevel, "green");
    assert.equal(config.runtime.transportMode, "aether-hub");
  });

  it("enforces single transportMode to prevent duplicate local agents", () => {
    const mixed = validateFactoryConfig({
      apiVersion: "software-factory/v1",
      kind: "FactoryConfig",
      metadata: { name: "mixed-factory" },
      runtime: { transportMode: "aether-hub" },
      providers: {
        dup: { kind: "local-cli", preset: "codex" },
        hub: { kind: "aether-a2a", peer: "local", agentId: "codex" },
      },
      roles: {
        planner: { primary: "hub" },
        builder: { primary: "dup" },
        reviewer: { primary: "hub" },
      },
    });
    assert.equal(mixed.valid, false);
    assert.ok(mixed.issues.some((i) => i.path === "providers.dup.kind"));
  });

  it("rejects hardcoded apiKey in FactoryConfig", () => {
    const res = validateFactoryConfig({
      apiVersion: "software-factory/v1",
      kind: "FactoryConfig",
      metadata: { name: "bad-factory" },
      providers: {
        bad: {
          kind: "openai-compatible",
          baseUrl: "http://127.0.0.1:18082/v1",
          model: "deepseek-v4.1-flash",
          apiKey: "sk-hardcoded-secret",
        },
      },
      roles: {
        planner: { primary: "bad" },
        builder: { primary: "bad" },
        reviewer: { primary: "bad" },
      },
    });
    assert.equal(res.valid, false);
    assert.ok(res.issues.some((i) => i.path === "providers.bad.apiKey"));
  });

  it("rejects WorkOrder missing required scope and invalid riskLevel", () => {
    const res = validateWorkOrder({
      apiVersion: "software-factory/v1",
      kind: "WorkOrder",
      metadata: { id: "Bad ID", title: "x", riskLevel: "purple" },
      target: { repo: "." },
      intent: { goal: "g", requirements: [] },
      scope: { allowedPaths: [] },
      gates: {},
    });
    assert.equal(res.valid, false);
    assert.ok(res.issues.some((i) => i.path === "metadata.id"));
    assert.ok(res.issues.some((i) => i.path === "metadata.riskLevel"));
    assert.ok(res.issues.some((i) => i.path === "scope.allowedPaths"));
  });
});

describe("Scope evaluation & pre-write patch guard", () => {
  it("enforces allowedPaths and forbiddenPaths with Windows path normalization", () => {
    const res = evaluateScope(
      ["src\\greet.mjs", "tests/greet.test.mjs", ".env.local", "package.json"],
      ["src/**", "tests/**"],
      [".env*", "package.json"]
    );
    assert.equal(res.ok, false);
    assert.deepEqual(res.allowed, ["src/greet.mjs", "tests/greet.test.mjs"]);
    assert.equal(res.violations.length, 2);
  });

  it("blocks path traversal and out-of-scope file writes before touching disk", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sf-patch-"));
    try {
      assert.throws(
        () =>
          applyFileOperations({
            worktreePath: tmp,
            operations: [{ action: "write", path: "../escape.txt", content: "nope" }],
            allowedPaths: ["src/**"],
          }),
        /unsafe file operation path/i
      );
      assert.throws(
        () =>
          applyFileOperations({
            worktreePath: tmp,
            operations: [{ action: "write", path: "package.json", content: "{}" }],
            allowedPaths: ["src/**"],
            forbiddenPaths: ["package.json"],
          }),
        /Pre-write scope violation/i
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
