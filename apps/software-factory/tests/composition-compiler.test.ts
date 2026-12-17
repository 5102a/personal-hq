import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { stringify } from "yaml";
import { diffDefinitions, loadCatalog } from "../src/compositions/catalog.js";
import { compileFlow, flowDigest } from "../src/compositions/compiler.js";
import { MAX_FLOW_NODES, type FlowCatalogItem, type PipelineDefinition } from "../src/compositions/definition.js";
import type { FlowCapability, FlowRequest } from "../src/compositions/types.js";
import type { ProjectConfig } from "../src/types.js";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-catalog-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project: ProjectConfig = {
    apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: "sample", name: "Sample" },
    target: { repo: "repo" },
    requiredGates: {
      deterministic: [
        { name: "setup", command: "private-command" },
        { name: "unit tests", requires: ["setup"], command: "private-command", inputs: ["package"] },
      ],
      holdout: [{ name: "suite", type: "command", command: "private-command" }],
    },
    externalInputs: { package: { owner: "qa", version: "v1" } },
  };
  const request: FlowRequest = {
    factoryId: "demo", projectId: "sample", requirementId: "case", goal: "acceptance",
    ref: "project/proof@1", inputs: { artifact: "release-1" },
  };
  const capabilities: Record<string, FlowCapability> = {
    lookup: { inputs: { artifact: "ArtifactRef" }, outputs: { page: "PageProof" }, available: true },
    verify: { inputs: { page: "PageProof" }, outputs: { report: "ReportRef" }, available: true, proves: "acceptance" },
  };
  const component: PipelineDefinition = {
    apiVersion: "software-factory/v2", kind: "PipelineDefinition", id: "read", revision: 1, level: "component",
    inputs: { artifact: "ArtifactRef" },
    nodes: [
      { id: "resolve", op: "observe", capability: "lookup", with: { artifact: "input.artifact" }, outputs: { page: "PageProof" } },
      { id: "inspect", op: "observe", capability: "verify", with: { page: "resolve.page" }, needs: ["resolve"], outputs: { report: "ReportRef" } },
    ],
    outputs: { report: "inspect.report" },
  };
  const entry: PipelineDefinition = {
    ...component, id: "proof", level: "entry", outputs: { report: "first.report" },
    nodes: [
      { id: "first", uses: "shared/read@1", with: { artifact: "input.artifact" } },
      { id: "second", uses: "shared/read@1", with: { artifact: "input.artifact" } },
      { id: "done", op: "join", needs: ["first", "second"] },
    ],
  };
  const item = (definition: PipelineDefinition, scope = "project"): FlowCatalogItem => ({
    ref: scope + "/" + definition.id + "@" + definition.revision, digest: flowDigest(definition), definition,
  });
  const preview = (catalog = [item(entry), item(component, "shared")]) =>
    compileFlow({ request, project, catalog, capabilities, policyDigest: "policy" });
  const read = () => loadCatalog(root, "sample", project);
  const dir = path.join(root, "compositions", "projects", "sample");
  return { root, project, request, capabilities, component, entry, preview, read, dir, item };
}

test("v2 catalog is scoped, read-only, pinned and exposes reverse references and differences", t => {
  const { root, dir, component, entry, read, preview } = fixture(t);
  const shared = path.join(root, "compositions", "shared");
  fs.mkdirSync(shared, { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(shared, "one.yaml"), stringify(component));
  fs.writeFileSync(path.join(dir, "entry.json"), JSON.stringify(entry));
  fs.writeFileSync(path.join(shared, "two.yaml"), stringify({ ...component, revision: 2, nodes: component.nodes.slice(0, 1), outputs: {} }));
  fs.writeFileSync(path.join(dir, "..", "other.yaml"), "unrelated");
  const before = fs.readdirSync(root, { recursive: true });
  const catalog = read();
  assert.equal(catalog.length, 4);
  const first = catalog.find(item => item.ref === "shared/read@1")!;
  assert.deepEqual(first.referencedBy, ["project/proof@1"]);
  const diff = diffDefinitions(first, catalog.find(item => item.ref === "shared/read@2")!);
  assert.deepEqual(diff.removed, ["inspect"]);
  assert.equal(diff.outputsChanged, true);
  const plan = preview(catalog);
  assert.deepEqual(preview(read()), plan);
  assert.deepEqual(fs.readdirSync(root, { recursive: true }), before);
  assert.equal(Object.keys(plan.resolvedDefinitions).length, 2);
  assert.doesNotMatch(JSON.stringify([catalog, plan]), /private-command/);
  first.definition.nodes.pop();
  assert.throws(() => preview(catalog), /pinned revision/);
  fs.writeFileSync(path.join(shared, "conflict.yaml"), stringify(first.definition));
  assert.throws(read, /Conflicting definitions/);
});

test("catalog rejects symlink escape, duplicate mapping keys and malformed content without leaking it", t => {
  const { dir, read, entry } = fixture(t);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "file.yaml");
  fs.writeFileSync(file, stringify(entry) + "id: private-text\n");
  assert.throws(read, /^FlowError: Malformed composition file$/);
  fs.unlinkSync(file);
  fs.symlinkSync(path.dirname(dir), file, "junction");
  assert.throws(read, /Invalid composition file/);
  fs.unlinkSync(file);
  fs.rmdirSync(dir);
  fs.symlinkSync(path.dirname(dir), dir, "junction");
  assert.throws(read, /real composition directory/);
});

test("repeated aliases expand independently and a component can be the root", t => {
  const { request, preview, capabilities } = fixture(t);
  const { planDigest, ...plan } = preview();
  assert.equal(planDigest, flowDigest(JSON.parse(JSON.stringify(plan))));
  assert.deepEqual(plan.outputs, { report: "first/inspect.report" });
  assert.deepEqual(plan.nodes.map(n => n.needs), [[], ["first/resolve"], [], ["second/resolve"], ["first/inspect", "second/inspect"]]);
  assert.deepEqual(plan.nodes[3]!.with, { page: "second/resolve.page" });
  assert.deepEqual(plan.gaps, []);
  capabilities.lookup!.version = "v2";
  assert.notEqual(preview().planDigest, planDigest);
  request.ref = "shared/read@1";
  const alone = preview();
  assert.deepEqual(alone.outputs, { report: "inspect.report" });
  assert.deepEqual(alone.nodes.map(n => n.outputs), plan.nodes.slice(0, 2).map(n => n.outputs));
  assert.deepEqual(alone.nodes[1]!.with, { page: "resolve.page" });
  assert.equal(plan.request.ref, "project/proof@1");
});

test("host prerequisites must be ancestors, including across calls and when launching a component alone", t => {
  const { entry, component, request, capabilities, preview } = fixture(t);
  capabilities.origin = { inputs: {}, outputs: {}, available: true };
  capabilities.verify!.requires = ["lookup", "origin"];
  entry.nodes = [
    { id: "prepare", op: "observe", capability: "origin" },
    { ...entry.nodes[0]!, needs: ["prepare"] },
  ];
  const ok = preview();
  assert.deepEqual(ok.nodes.find(n => n.nodePath === "first/resolve")!.needs, ["prepare"]);
  assert.deepEqual(ok.gaps, []);
  delete entry.nodes[1]!.needs;
  assert.throws(preview, /first\/inspect: missing upstream capability origin/);
  request.ref = "shared/read@1";
  assert.throws(preview, /inspect: missing upstream capability origin/);
  capabilities.verify!.requires = ["lookup"];
  assert.deepEqual(preview().gaps, []);
  component.nodes = [{ id: "inspect", op: "observe", capability: "verify", with: { page: "input.artifact" } }];
  component.inputs = { artifact: "PageProof" };
  assert.throws(preview, /inspect: missing upstream capability lookup/);
});

test("a caller waits on all terminal leaves but binds the exact producing leaf", t => {
  const { entry, component, capabilities, preview } = fixture(t);
  component.nodes.push({ id: "audit", op: "observe", capability: "lookup", with: { artifact: "input.artifact" } });
  entry.nodes = [
    entry.nodes[0]!,
    { id: "combine", op: "observe", capability: "collect", with: { source: "first.report" }, needs: ["first"] },
  ];
  capabilities.collect = { available: true, inputs: { source: "ReportRef" }, outputs: {} };
  const last = preview().nodes.at(-1)!;
  assert.deepEqual(last.needs, ["first/audit", "first/inspect"]);
  assert.deepEqual(last.with, { source: "first/inspect.report" });
  capabilities.collect.inputs.source = "PageProof";
  assert.throws(preview, /contract/);
});

test("a file cannot impersonate the built-in verification projection when a project has no checks", t => {
  const { project, read, entry, dir } = fixture(t);
  delete project.requiredGates;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "one.yaml"), stringify({ ...entry, id: "verify-only" }));
  assert.throws(read, /Reserved verification/);
});

test("every consumer gets its own gap, and lower-level proofs cannot satisfy another goal", t => {
  const { request, preview, capabilities } = fixture(t);
  request.inputs = {};
  assert.deepEqual(preview().gaps.map(g => g.nodePath), ["first/resolve", "second/resolve"]);
  request.goal = "live";
  assert.throws(preview, /No host/);
  delete capabilities.verify;
  const codes = preview().gaps.map(g => g.code);
  assert.ok(codes.includes("GOAL_UNPROVEN") && codes.includes("CAPABILITY_MISSING"));
  for (const value of ["invalid/value", "private..ref", "token-placeholder"]) {
    request.inputs = { artifact: value };
    assert.throws(preview, (error: Error) => error.message.includes("opaque input") && !error.message.includes(value));
  }
  request.inputs = { token: "placeholder" };
  assert.throws(preview, /opaque input/);
  request.inputs = { undeclared: "extra" };
  assert.throws(preview, /Undeclared/);
});

test("cycles, aliases, depth, over-expansion, untyped inputs and authority escalation fail closed", t => {
  const { entry, component, preview, item } = fixture(t);
  const invalid = (nodes: unknown, pattern: RegExp) => {
    const bad = { ...entry, nodes: nodes as PipelineDefinition["nodes"] };
    assert.throws(() => preview([item(bad), item(component, "shared")]), pattern);
  };
  const first = entry.nodes[0]!;
  invalid([{ ...first, uses: "project/proof@1" }], /cycle/);
  invalid([first, first], /Duplicate/);
  invalid([{ ...first, needs: ["missing"] }], /missing dependency/);
  invalid([{ ...first, needs: ["second"] }, { ...entry.nodes[1], needs: ["first"] }], /Cycle/);
  invalid(["a", "b", "c", "d", "e"].map((id, index) => ({
    id, op: "join", needs: [["b"], ["c"], ["a"], ["e"], ["d"]][index],
  })), /d -> e -> d/);
  invalid([{ ...first, with: {} }], /contract/);
  invalid([{ ...first, with: { artifact: "other.value" } }], /direct dependency/);
  invalid([{ ...first, with: { artifact: "input.unknown" } }], /unknown port/);
  invalid([{ ...first, uses: "shared/read@latest" }], /pinned/);
  for (const injected of [{ command: "untrusted" }, { op: "join" }, { when: "unknown" }, { allowedPaths: ["*"] }]) {
    invalid([{ ...first, ...injected }], /unsupported field/);
  }
  invalid([{ id: "bad", op: "action" }], /unsupported operation/);
  invalid(Array.from({ length: MAX_FLOW_NODES }, (_, i) => ({ ...first, id: "node-" + i })), /expanded node limit/);
  const nested = (uses: string) => preview([item(entry), item({ ...component, nodes: [{ id: "other", uses }] }, "shared")]);
  assert.throws(() => nested("project/proof@1"), /cycle/);
  assert.throws(() => nested("shared/another@1"), /atomic component/);
  component.inputs = { artifact: "PageProof" };
  assert.throws(preview, /contract/);
  component.expiresAt = "2000-01-01T00:00:00Z";
  assert.throws(preview, /Expired/);
});

test("verify-only is generated from mandatory checks, enforcing name, layer, prerequisites and external inputs", t => {
  const { root, read, preview, request, project, item } = fixture(t);
  request.ref = "project/verify-only@1";
  request.goal = "verify";
  delete request.inputs;
  const plan = preview(read());
  assert.deepEqual(fs.readdirSync(root), []);
  assert.deepEqual(plan.nodes.map(n => n.check), ["setup", "suite", "unit tests"]);
  assert.deepEqual(plan.nodes.find(n => n.check === "unit tests")!.needs, ["setup"]);
  assert.equal(plan.nodes.find(n => n.check === "suite")!.layer, "holdout");
  assert.doesNotMatch(JSON.stringify(plan), /private-command/);
  project.externalInputs!.package!.expiresAt = "2000-01-01T00:00:00Z";
  assert.deepEqual(preview(read()).gaps.map(g => [g.input, g.owner]), [["package", "qa"]]);
  const bad = read()[0]!.definition;
  bad.nodes[1]!.needs = [];
  assert.throws(() => preview([item(bad)]), /prerequisite/);
  bad.nodes.pop();
  assert.throws(() => preview([item(bad)]), /requiredGates.holdout/);
  project.requiredGates = {};
  assert.deepEqual(read(), []);
  assert.throws(() => preview([item(bad)]), /unknown or conflicting/);
});

test("optional observations bind Boolean conditions to the root input, never treating missing as false", t => {
  const { entry, component, request, capabilities, preview } = fixture(t);
  capabilities.audit = { inputs: {}, outputs: {}, available: true, optional: true };
  component.inputs!.flag = "Boolean";
  component.nodes.push({
    id: "extra", op: "observe", capability: "audit", when: { input: "input.flag", equals: "true" },
  });
  entry.inputs = { artifact: "ArtifactRef", enabled: "Boolean" };
  entry.nodes = [{ id: "first", uses: "shared/read@1", with: { flag: "input.enabled", artifact: "input.artifact" } }];
  const waiting = preview();
  const optional = waiting.nodes.find(node => node.nodePath === "first/extra")!;
  assert.equal(optional.required, true);
  assert.deepEqual(optional.condition, { input: "enabled", equals: "true", decision: "waiting" });
  assert.deepEqual(waiting.gaps.map(g => [g.code, g.nodePath, g.input]), [["INPUT_MISSING", "first/extra", "enabled"]]);
  request.inputs!.enabled = "false";
  capabilities.audit.available = false;
  const skipped = preview();
  assert.deepEqual(skipped.gaps, []);
  assert.notEqual(skipped.planDigest, waiting.planDigest);
  assert.equal(skipped.nodes.find(n => n.condition)?.required, false);
  assert.equal(skipped.nodes.find(n => n.condition)?.condition?.decision, "not_applicable");
  request.inputs!.enabled = "true";
  const selected = preview();
  assert.equal(selected.nodes.find(n => n.condition)?.condition?.decision, "apply");
  assert.equal(selected.nodes.find(n => n.condition)?.required, true);
  assert.equal(selected.gaps[0]?.code, "CAPABILITY_MISSING");
  assert.notEqual(selected.planDigest, skipped.planDigest);
  request.inputs!.enabled = "yes";
  assert.throws(preview, /invalid condition value/);
});

test("optional Enum conditions require a trusted allowlist, cannot hide evidence or act as data sources", t => {
  const { request, component, capabilities, preview } = fixture(t);
  request.ref = "shared/read@1";
  component.inputs!.device = "Enum";
  const when = { input: "input.device", equals: "mobile" };
  component.nodes.push({ id: "extra", op: "observe", capability: "audit", when });
  const host: FlowCapability = { inputs: {}, outputs: { page: "PageProof" }, available: true };
  capabilities.audit = host;
  request.inputs!.device = "mobile";
  assert.throws(preview, /only optional/);
  host.optional = true;
  assert.throws(preview, /host enumeration/);
  host.enumValues = ["desktop", "mobile"];
  assert.equal(preview().nodes.find(n => n.condition)?.condition?.decision, "apply");
  request.inputs!.device = "unknown";
  assert.throws(preview, /host enumeration/);
  request.inputs!.device = "desktop";
  assert.equal(preview().nodes.find(n => n.condition)?.condition?.decision, "not_applicable");
  host.proves = "acceptance";
  assert.throws(preview, /only optional/);
  delete host.proves;
  capabilities.verify!.requires = ["audit"];
  assert.throws(preview, /only optional/);
  delete capabilities.verify!.requires;
  component.outputs = { page: "extra.page" };
  assert.throws(preview, /unknown port extra.page/);
  component.outputs = {};
  component.nodes.push({
    id: "consumer", op: "observe", capability: "verify", needs: ["extra"], with: { page: "extra.page" },
  });
  assert.throws(preview, /unknown port extra.page/);
  component.nodes.pop();
  when.input = "input.artifact";
  assert.throws(preview, /Boolean or Enum/);
  when.input = "resolve.page";
  assert.throws(preview, /condition on an input/);
});

test("Boolean inputs produced by a previous leaf cannot control the optional branch", t => {
  const { entry, request, component, capabilities, preview } = fixture(t);
  capabilities.flag = { inputs: {}, outputs: { enabled: "Boolean" }, available: true };
  capabilities.audit = { inputs: {}, outputs: {}, available: true, optional: true };
  component.inputs!.flag = "Boolean";
  component.nodes.push({
    id: "extra", op: "observe", capability: "audit", when: { input: "input.flag", equals: "true" },
  });
  entry.inputs = { artifact: "ArtifactRef" };
  entry.nodes = [
    { id: "flag", op: "observe", capability: "flag" },
    { id: "first", uses: "shared/read@1", needs: ["flag"], with: { artifact: "input.artifact", flag: "flag.enabled" } },
  ];
  assert.throws(preview, /root input/);
  request.ref = "shared/read@1";
  for (const node of [
    { id: "extra", op: "check", check: "setup" },
    { id: "extra", op: "join", needs: ["inspect"] },
  ] satisfies PipelineDefinition["nodes"]) {
    component.nodes[2] = Object.assign(node, { when: { input: "input.flag", equals: "true" } });
    assert.throws(preview, /unsupported field/);
  }
});

test("inspect can run a single registered project check but never bypass its own prerequisites", t => {
  const { component, request, item, preview } = fixture(t);
  request.ref = "shared/read@1";
  request.goal = "inspect";
  delete request.inputs;
  const single: PipelineDefinition = {
    ...component, inputs: {}, outputs: {}, nodes: [{ id: "one", op: "check", check: "setup" }],
  };
  const run = () => preview([item(single, "shared")]);
  const plan = run();
  assert.equal(plan.request.goal, "inspect");
  assert.deepEqual(plan.nodes.map(n => n.check), ["setup"]);
  request.goal = "verify";
  assert.throws(run, /requiredGates/);
  request.goal = "inspect";
  single.nodes[0] = { id: "one", op: "check", check: "unit tests" };
  assert.throws(run, /prerequisite/);
  single.nodes[0] = { id: "one", op: "check", check: "unknown" };
  assert.throws(run, /unknown or conflicting/);
});

test("inspect accepts a read-only component without a business proof, preserving binding and host restrictions", t => {
  const { request, capabilities, preview } = fixture(t);
  request.ref = "shared/read@1";
  delete capabilities.verify!.proves;
  assert.throws(preview, /No host/);
  request.goal = "inspect";
  assert.deepEqual(preview().gaps, []);
  capabilities.lookup!.available = false;
  delete request.inputs;
  assert.deepEqual(preview().gaps.map(g => g.code), ["CAPABILITY_MISSING", "INPUT_MISSING"]);
  capabilities.verify!.requires = ["another"];
  assert.throws(preview, /missing upstream capability/);
});
