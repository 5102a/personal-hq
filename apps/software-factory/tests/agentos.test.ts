import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve } from "node:path";
import { agentOsInvocation, checkAgentOs, managedProvider, validBinding, type AgentOsBinding } from "../src/adapters/agentos.js";
import { validateFactoryConfig } from "../src/config/loader.js";

const b: AgentOsBinding = { binary: resolve("runtime"), app: "demo", role: "builder", space: "sample",
  candidates: ["codex", "claude"], required: "codex" };

test("factory selects by role and passes prompts only via stdin", () => {
  const invoke = (attempt: string) => agentOsInvocation(b, "run", attempt, resolve("tree"),
    { operation: "prompt", prompt: "synthetic message" });
  const a = invoke("a");
  assert.deepEqual(a.args, ["app-call", "--text"]);
  assert.equal(JSON.parse(a.stdin).required, "codex");
  assert.equal(JSON.parse(a.stdin).prompt, "synthetic message");
  assert.equal(a.request, invoke("a").request);
  assert.notEqual(a.request, invoke("b").request);
});

test("managed bindings reject invalid routes and local overrides", () => {
  assert.equal(validBinding({ ...b, binary: "relative" }), false);
  assert.equal(validBinding({ ...b, candidates: ["claude"] }), false);
  assert.throws(() => managedProvider({ ...b, candidates: ["codex", "codex"] }));
  const provider = managedProvider(b);
  const config = { apiVersion: "software-factory/v1", kind: "FactoryConfig", metadata: { name: "demo" },
    providers: { test: provider }, roles: { planner: { primary: "test" }, builder: { primary: "test" }, reviewer: { primary: "test" } } };
  assert.equal(validateFactoryConfig(config).valid, true);
  provider.command = "other";
  assert.equal(validateFactoryConfig(config).valid, false);
});

test("untyped callers cannot override binding, change role or send a prompt via preflight", () => {
  const bypass = { operation: "probe" as const, role: "admin", space: "other" };
  assert.throws(() => agentOsInvocation(b, "run", "one", resolve("tree"), bypass), /invalid_agentos_operation/);
  assert.throws(() => checkAgentOs(b, "run", "one", resolve("tree"),
    // @ts-expect-error simulate a client without static checks
    { operation: "prompt", prompt: "synthetic" }), /invalid_agentos_operation/);
});
