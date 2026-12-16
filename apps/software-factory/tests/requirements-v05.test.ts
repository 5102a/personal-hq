import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildRequirements, listRequirementMetadata, saveRequirement } from "../src/delivery/requirements.js";
import type { SessionDetail } from "../src/types.js";

const input = { projectId: "app", requirementId: "theme", title: "Theme", acceptance: ["Use dark colors"] };

function run(sessionId: string, specId: string, day: number, projectId = "app", factoryId = "factory"): SessionDetail {
  const ids = { factoryId, projectId, requirementId: "theme", specId, status: "passed" };
  const startedAt = "2026-01-0" + day + "T00:00:00Z";
  return {
    summary: { ...ids, sessionId, startedAt, updatedAt: startedAt, currentStage: "gate" },
    state: { ...ids, runId: sessionId, workflowVersion: "v" + day, decisions: [{ knownCostUsd: 0.25 }] },
    receipt: { ...ids, runId: sessionId, executionMs: 80, waitingMs: 20, evidence: { local: "passed" } },
    progress: { delivery: "confirmed", live: "confirmed", interventionCount: 1 },
  } as SessionDetail;
}

test("requirement metadata survives reopening and is isolated by factory and project", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-requirement-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(listRequirementMetadata(dir, "factory", "app"), []);
  assert.throws(() => saveRequirement(dir, "factory", { ...input, acceptance: [" "] }));
  saveRequirement(dir, "factory", input);
  saveRequirement(dir, "factory", { ...input, title: "Updated", specIds: ["css", "css"] });
  saveRequirement(dir, "factory", { ...input, projectId: "other" });
  saveRequirement(dir, "second", { ...input, requirementId: "../theme" });
  assert.deepEqual(listRequirementMetadata(dir, "second", "app"), [{ ...input, requirementId: "../theme" }]);
  const items = buildRequirements("factory", [], listRequirementMetadata(dir, "factory", "app"));
  assert.equal(items.length, 1);
  const app = items.find(item => item.projectId === "app")!;
  assert.equal(app.title, "Updated");
  assert.deepEqual(app.acceptance, input.acceptance);
  assert.deepEqual(app.workOrders, [{ specId: "css", runs: [] }]);
  assert.deepEqual([app.local, app.delivery, app.live, app.executionMs], ["unknown", "unknown", "unknown", null]);
});

test("corrupt metadata only blocks its owning project, even for the same requirement ID", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-requirement-corrupt-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  saveRequirement(dir, "factory", input);
  const [file] = fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".json"));
  assert.ok(file);
  fs.writeFileSync(path.join(dir, file), "{");
  const other = { ...input, projectId: "other" };
  saveRequirement(dir, "factory", other);
  assert.throws(() => listRequirementMetadata(dir, "factory", "app"), SyntaxError);
  assert.deepEqual(listRequirementMetadata(dir, "factory", "other"), [other]);
});

test("latest run of each work order controls evidence while history retains versions and totals", () => {
  const latest = run("new", "css", 3);
  latest.progress!.delivery = "review";
  latest.progress!.live = "rolled_back";
  const items = buildRequirements("factory", [
    run("old", "css", 1), run("docs", "docs", 2), latest,
    run("other-project", "css", 2, "other"), run("other-factory", "css", 2, "app", "other"),
  ], [input]);
  assert.equal(items.length, 2);
  const app = items[0]!;
  assert.equal(app.workOrders.length, 2);
  assert.deepEqual(app.workOrders[0]!.runs.map(r => [r.runId, r.workflowVersion]), [["new", "v3"], ["old", "v1"]]);
  assert.deepEqual([app.local, app.delivery, app.live], ["passed", "review", "rolled_back"]);
  assert.deepEqual([app.interventionCount, app.executionMs, app.waitingMs, app.costUsd], [3, 240, 60, 0.75]);
  const [pending] = buildRequirements("factory", [run("ok", "css", 1)], [], [
    { projectId: "app", requirementId: "theme", specId: "docs" },
  ]);
  assert.equal(pending!.workOrders.length, 2);
  assert.equal(pending!.delivery, "unknown");
});

test("stale checks and resumed waits cannot reuse previous success", () => {
  const detail = run("run", "css", 1);
  detail.staleChecks = [{ name: "theme", layer: "deterministic" }];
  const [stale] = buildRequirements("factory", [detail]);
  assert.deepEqual([stale!.local, stale!.delivery, stale!.live], ["pending", "unknown", "unknown"]);
  delete detail.staleChecks;
  detail.evidenceStale = true;
  const [upstream] = buildRequirements("factory", [detail]);
  assert.equal(upstream!.live, "unknown");
  assert.match(upstream!.workOrders[0]!.runs[0]!.nextAction, /Revalidate/);
  delete detail.evidenceStale;
  detail.state.status = detail.summary.status = "waiting_inputs";
  detail.state.wait = { reason: "resources", gaps: [{ owner: "ops", inputs: ["slot"] }], since: detail.summary.startedAt };
  const current = buildRequirements("factory", [detail])[0]!.workOrders[0]!.runs[0]!;
  assert.equal(current.wait?.gaps[0]?.owner, "ops");
  assert.match(current.nextAction, /resources/);
  assert.equal(current.delivery, "unknown");
  assert.equal(current.executionMs, null);
});

test("legacy receipts without requirement, workflow, cost or time evidence retain unknown values", () => {
  const detail = run("legacy", "css", 1);
  delete detail.summary.requirementId;
  delete detail.state.requirementId;
  delete detail.state.workflowVersion;
  delete detail.state.decisions;
  delete detail.receipt!.requirementId;
  delete detail.receipt!.executionMs;
  delete detail.receipt!.waitingMs;
  delete detail.receipt!.evidence;
  delete detail.progress;
  const [item] = buildRequirements("factory", [detail]);
  assert.equal(item!.requirementId, "css");
  assert.equal(item!.workOrders[0]!.runs[0]!.workflowVersion, null);
  assert.deepEqual([item!.local, item!.delivery, item!.live], ["unknown", "unknown", "unknown"]);
  assert.deepEqual([item!.costUsd, item!.executionMs, item!.waitingMs], [null, null, null]);
});

test("revision rollup keeps split units, changed versions and unscoped runs separate until explicit selection", () => {
  function unit(id: string, day: number, unitId: string | undefined, version: string, ready = true) {
    const item = run(id, "css", day);
    const rev = { unitId, baseSha: "0".repeat(40), headSha: version.repeat(40) };
    item.summary.revision = item.state.revision = item.receipt!.revision = rev;
    item.deliveryEvidence = { target: "verified", environment: "ppe", local: "passed",
      pipeline: ready ? "confirmed" : "pending", delivery: ready ? "confirmed" : "pending",
      live: "unknown", gaps: [], artifacts: [], hostActivity: [] };
    return item;
  }
  const units = [unit("a-old", 1, "a", "a", false), unit("b", 2, "b", "b"),
    unit("a-new", 3, "a", "c"), unit("anonymous", 4, undefined, "a", false), unit("another", 5, undefined, "a")];
  const [all] = buildRequirements("factory", units, [input]);
  assert.equal(all!.pipeline, "pending");
  assert.equal(all!.delivery, "pending");
  assert.equal(all!.live, "unknown");
  assert.equal(all!.workOrders[0]?.runs.filter(r => r.selected).length, 5);
  const [latest] = buildRequirements("factory", units, [{ ...input, requiredRunIds: ["a-new", "b"] }]);
  assert.equal(latest!.verifiedStages.pipeline, "confirmed");
  assert.equal(latest!.verifiedStages.delivery, "confirmed");
  assert.deepEqual(latest!.workOrders[0]?.runs.filter(r => r.selected).map(r => r.runId), ["a-new", "b"]);
  assert.equal(latest!.interventionCount, 5);
  const [missing] = buildRequirements("factory", units, [{ ...input, requiredRunIds: ["a-new", "missing"] }]);
  assert.equal(missing!.delivery, "unknown");
  assert.equal(missing!.pipeline, "unknown");
  const [superseded] = buildRequirements("factory", [{ ...units[0]!, summary: { ...units[0]!.summary,
    actions: { kind: "superseded", nextAction: "replaced" } } }, units[1]!], [input]);
  assert.equal(superseded!.delivery, "confirmed");
  assert.equal(superseded!.workOrders[0]?.runs.length, 2);
});
