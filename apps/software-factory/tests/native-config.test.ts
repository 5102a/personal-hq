import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { handleMcpJsonRpc } from "../src/mcp/handler.js";
import { startFactoryServer } from "../src/server/index.js";
import { createFactoryKernel, createRemoteFactoryClient, loadWorkOrder, validateWorkOrder } from "../src/kernel/index.js";

test("execution selection survives SDK creation and loading; old work orders stay unchanged", t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-mode-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
  kernel.factories.create({ id: "fixture", transportMode: "local-only" });
  const base = { id: "legacy", repo: homeDir, goal: "Verify a fixture" };
  const legacy = kernel.factories.createSpec("fixture", base);
  assert.ok(!Object.hasOwn(legacy.spec, "execution"));
  for (const mode of ["native", "managed", "auto"] as const) {
    const input = { ...base, id: "mode-" + mode, execution: { mode } };
    const saved = kernel.factories.createSpec("fixture", input);
    assert.deepEqual(loadWorkOrder(saved.specPath).execution, { mode });
  }
});

test("execution rejects unknown modes and extra or malformed settings", () => {
  const base = {
    apiVersion: "software-factory/v1", kind: "WorkOrder",
    metadata: { id: "mode-test", title: "Test", riskLevel: "green" },
    target: { repo: "." }, intent: { goal: "Test", requirements: ["Check"] },
    scope: { allowedPaths: ["src/**"] }, gates: { review: { enabled: true } },
  };
  assert.equal(validateWorkOrder(base).valid, true);
  for (const execution of [null, "native", {}, { mode: "Native" }, { mode: "native", skipReview: true }]) {
    const result = validateWorkOrder({ ...base, execution });
    assert.equal(result.valid, false);
    assert.ok(result.issues.some(issue => issue.path.startsWith("execution")));
  }
});

test("HTTP, MCP and CLI persist the same requested mode without starting a run", async t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-create-mode-"));
  const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
  const factoryId = "fixture";
  kernel.factories.create({ id: factoryId, transportMode: "local-only" });
  const server = await startFactoryServer({ kernel, port: 0, writeDescriptor: false });
  t.after(async () => {
    await server.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  });
  const client = createRemoteFactoryClient({ baseUrl: server.url, token: server.token });
  const execution = { mode: "native" } as const;
  const base = { goal: "Check mode", execution, repo: homeDir };
  const http = await client.factories.createSpec(factoryId, { ...base, id: "http-order" });
  const mcp = await handleMcpJsonRpc(kernel, {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "sf_workorder_create", arguments: { ...base, factoryId, id: "mcp-order" } },
  });
  assert.ok(!mcp?.error);
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const args = ["--home", homeDir, "--factory", factoryId, "--repo", homeDir, "--execution"];
  const init = (id: string, mode: string) => execFileSync(process.execPath, [cli, "init", id, ...args, mode],
    { windowsHide: true, stdio: "pipe", timeout: 15000 });
  init("cli-order", "native");
  for (const id of ["http-order", "mcp-order", "cli-order"]) {
    const spec = loadWorkOrder(path.join(path.dirname(http.specPath), id + ".yaml"));
    assert.deepEqual(spec.execution, execution, id);
  }
  assert.throws(() => init("bad-order", "unknown"), /execution/);
  assert.equal(kernel.sessions.list({ factoryId }).length, 0);
});
