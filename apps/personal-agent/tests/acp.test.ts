import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { acp } from "../src/acp.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const plan = { projectId: "p", nodeId: "master", sourceId: "src", sourceSha256: sha("source") };
const signal = new AbortController().signal;
const allow = () => {};
const deny = () => { throw Error("expired"); };

function fixture(t: TestContext) {
  const url = process.env.PA_ACP_URL;
  process.env.PA_ACP_URL = "http://127.0.0.1:31111";
  t.after(() => {
    if (url === undefined) delete process.env.PA_ACP_URL; else process.env.PA_ACP_URL = url;
  });
  const identity = { project_id: "p", node_id: "master" };
  const graph = { project_id: "p", revision: 1, nodes: [{ id: "master", kind: "tool", params: { type_id: "tool.audio.master" } }] };
  const inputs = { audio: "src" };
  const snapshot = { node_hash: sha("node"), graph_revision: 1, input_material_ids: inputs, expected_run_count: 1,
    foreground_local: false, execution_placement: { policy: "local_required_cloud_first_v1", processing_class: "local_processing", backend: "comfyui" } };
  const quote = { schema: "acp-paid-quote-v1", ...identity, idempotency_key: "op", paid: false, expected_submissions: 0 };
  const job = { ...identity, job_id: "j", status: "queued", run_ids: [] as string[], outputs: {} };
  const report = { schema_version: 1, processing: "ffmpeg.two_pass_loudnorm", source_material_id: "src",
    source_sha256: plan.sourceSha256, output_sha256: sha("master"), output: { samples: 48000, bits: 24, sample_rate: 48000, codec: "pcm_s24le" },
    targets: { integrated_lufs: -16, true_peak_dbtp: -1.5 }, measured_output: { integrated_lufs: -16, true_peak_dbtp: -1.8 },
    expected_output_samples: 48000, full_decoded_samples_preserved: true, two_pass_loudnorm: true,
    measured_validation_passed: true, requires_review: true, business_stage3_approved: false };
  const lookup = { schema: "acp-graph-job-lookup-v1", ...identity, idempotency_key: "op" };
  const match = { job, snapshot, node_type_id: "tool.audio.master" };
  const state = { found: false, offline: false, lookups: 0, submits: 0, cancels: 0, lost: false, role: "test", broken: "", fakeRun: false };
  t.mock.method(globalThis, "fetch", async (target: string, opts: RequestInit) => {
    const path = new URL(target).pathname;
    const json = Response.json;
    assert.equal(opts.redirect, "error");
    switch (path) {
      case "/healthz": return json({ ok: true, service: "acp-runtime", instance_role: state.role });
      case "/projects/p/graph": return json(graph);
      case "/projects/p/graph/nodes/master/run-snapshot": return json(snapshot);
      case "/projects/p/graph/nodes/master/paid-quote": return json(quote);
      case "/projects/p/graph/nodes/master/jobs/lookup":
        assert.equal(opts.method, "POST");
        assert.deepEqual(JSON.parse(String(opts.body)), { idempotency_key: "op" });
        state.lookups++;
        if (state.offline) return new Response(null, { status: 404 });
        return json({ ...lookup, match: state.found ? match : null });
      case "/projects/p/graph/nodes/master/jobs":
        assert.deepEqual(JSON.parse(String(opts.body)), { idempotency_key: "op" });
        state.submits++; state.found = true;
        if (state.lost) throw Error("lost");
        return json(job);
      case "/graph/jobs/j": return json(job);
      case "/graph/jobs/j/cancel":
        state.cancels++;
        job.status = "canceled";
        if (state.lost) throw Error("lost");
        return json(job);
      case "/graph/node-runs/r": return json({ ...identity, node_run_id: "r", graph_revision: 1, node_hash: snapshot.node_hash,
        status: job.status, inputs_json: JSON.stringify(state.fakeRun ? {} : inputs), outputs_json: JSON.stringify(job.outputs) });
      case "/graph/jobs/j/provider-tasks": return json({ ...job, tasks: job.run_ids.map(node_run_id =>
        ({ node_run_id, run_status: job.status, provider: null, external_task_id: null })) });
    }
    const [, id] = /^\/materials(?:-v2)?\/([^/]+)/.exec(path) ?? [];
    assert(id && ["src", "a", "b"].includes(id), path);
    const bytes = id === "src" ? "source" : id === "a" ? "master" : JSON.stringify(report);
    if (path.endsWith("/download")) return new Response(state.broken === id ? "damaged" : bytes);
    if (path.endsWith("/lineage")) return json({ material_id: id, produced_by: "r", derived_from: ["src"], input_bindings: inputs });
    return json({ material_id: id, project_id: "p", type_id: id === "b" ? "structured-data" : "audio",
      mime_type: id === "b" ? "application/json" : "audio/wav", sha256: sha(bytes), size_bytes: bytes.length });
  });
  return { state, lookup, match, graph, snapshot, quote, job, report };
}

test("exact original job survives lost acknowledgements and a stale owner cannot cancel", async t => {
  const { state } = fixture(t);
  state.lost = true;
  const recovered = await acp.run(plan, "op", signal, allow);
  assert.equal(recovered.evidence?.jobId, "j");
  const seen = await acp.inspect(plan, "op");
  assert.equal(seen.evidence?.jobId, "j");
  assert.equal(seen.status, "running");
  await assert.rejects(acp.cancel!(plan, "op", deny, seen), /expired/);
  await assert.rejects(acp.cancel!(plan, "op", allow, { ...seen, evidence: { jobId: "other" } }));
  assert.equal(state.cancels, 0);
  await assert.rejects(acp.cancel!(plan, "op", allow, seen));
  assert.equal((await acp.inspect(plan, "op")).status, "cancelled");
  assert.equal((await acp.cancel!(plan, "op", allow)).status, "cancelled");
  assert.equal(state.cancels, 1);
  assert.equal(state.submits, 1);
});

test("read-only recovery never creates or cancels an unbound job", async t => {
  const { state, lookup } = fixture(t);
  await assert.rejects(acp.inspect(plan, "op"));
  await assert.rejects(acp.cancel!(plan, "op", allow));
  state.found = true; lookup.node_id = "other";
  await assert.rejects(acp.cancel!(plan, "op", allow));
  await assert.rejects(acp.run(plan, "op", signal, allow));
  assert.equal(state.cancels + state.submits, 0);
});

test("active cancellation checks run evidence and a repeated start cannot post again", async t => {
  const { job, state } = fixture(t);
  const first = await acp.run(plan, "op", signal, allow);
  job.status = "running"; job.run_ids = ["r"];
  await acp.run(plan, "op", signal, deny);
  assert.equal(state.submits, 1);
  const cancelled = await acp.cancel!(plan, "op", allow, first);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.evidence?.runId, "r");
  state.fakeRun = true;
  await assert.rejects(acp.inspect(plan, "op", cancelled));
  assert.equal(state.cancels, 1);
});

test("only a frozen local free master may run", async t => {
  const { state, quote, snapshot, graph } = fixture(t);
  const run = () => acp.run(plan, "op", signal, allow);
  assert.throws(() => acp.validate({ ...plan, url: "invalid" }));
  await assert.rejects(acp.run(plan, "op", signal, deny), /expired/);
  await assert.rejects(acp.run(plan, "op", AbortSignal.abort(), allow));
  state.role = "production"; await assert.rejects(run); state.role = "isolated";
  state.broken = "src"; await assert.rejects(run); state.broken = "";
  quote.paid = true; await assert.rejects(run); quote.paid = false;
  quote.expected_submissions = 1; await assert.rejects(run); quote.expected_submissions = 0;
  snapshot.input_material_ids.audio = "other"; await assert.rejects(run); snapshot.input_material_ids.audio = "src";
  graph.nodes[0]!.params.type_id = "other"; await assert.rejects(run);
  process.env.PA_ACP_URL = "http://127.0.0.1:31111@elsewhere.invalid"; await assert.rejects(run);
  assert.equal(state.submits, 0);
});

test("completion checks original run, both output hashes and measured report, including late cancellation", async t => {
  const { job, state, report } = fixture(t);
  const result = await acp.run(plan, "op", signal, allow);
  assert.equal(result.status, "running");
  assert.equal(result.evidence?.jobId, "j");
  job.status = "succeeded"; job.run_ids = ["r"]; job.outputs = { audio: "a", report: "b" };
  const sync = () => acp.inspect(plan, "op", result);
  const done = await sync();
  assert.equal(done.status, "completed");
  assert.equal(done.evidence?.audioSha256, sha("master"));
  assert.equal(done.evidence?.reportSha256, sha(JSON.stringify(report)));
  assert.equal((await acp.cancel!(plan, "op", allow, result)).status, "completed");
  assert.equal(state.cancels, 0);
  state.fakeRun = true; await assert.rejects(sync); state.fakeRun = false;
  for (const id of ["a", "b"]) { state.broken = id; await assert.rejects(sync); }
  state.broken = "";
  report.measured_validation_passed = false;
  await assert.rejects(sync);
});

test("only an explicit scoped miss permits a first submission, never a missing API or a foreign key", async t => {
  const { state, lookup, match, graph } = fixture(t);
  const start = () => acp.run(plan, "op", signal, allow);
  state.offline = true; await assert.rejects(start);
  state.offline = false; lookup.idempotency_key = "other"; await assert.rejects(start);
  lookup.idempotency_key = "op"; state.found = true;
  match.node_type_id = "other"; await assert.rejects(start);
  match.node_type_id = "tool.audio.master"; graph.nodes.length = 0;
  assert.equal((await start()).evidence?.jobId, "j");
  match.job.node_id = "other"; await assert.rejects(acp.inspect(plan, "op"));
  assert.ok(state.lookups >= 5);
  assert.equal(state.submits, 0);
});
