import { createHash } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import type { Adapter, Outcome } from "./adapter.ts";
import { check, fields, key } from "./store.ts";

const digest = /^[a-f0-9]{64}$/;
function masterPlan(input: unknown) {
  fields(input, ["projectId", "nodeId", "sourceId", "sourceSha256"]);
  const { sourceSha256 } = input;
  check(typeof sourceSha256 === "string" && digest.test(sourceSha256));
  return { projectId: key(input.projectId), nodeId: key(input.nodeId), sourceId: key(input.sourceId), sourceSha256 };
}

function session(input: unknown, operationId: string, signal?: AbortSignal) {
  const plan = masterPlan(input);
  const { projectId, nodeId, sourceId, sourceSha256 } = plan;
  const inputs = { audio: sourceId };
  const body = { idempotency_key: key(operationId) };
  const { PA_ACP_URL: base } = process.env;
  check(base && /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(base) && new URL(base).origin === base, "acp_url");
  const graphPath = "/projects/" + projectId + "/graph";
  const nodePath = graphPath + "/nodes/" + nodeId;

  async function request(route: string, data?: object, guard?: () => void) {
    const timeout = AbortSignal.timeout(15000);
    const options: RequestInit = { redirect: "error", signal: signal ? AbortSignal.any([timeout, signal]) : timeout };
    if (data) Object.assign(options, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
    signal?.throwIfAborted();
    guard?.();
    const response = await fetch(base + route, options);
    check(response.ok, "acp_unconfirmed");
    return response;
  }
  const json = async (route: string, data?: object, guard?: () => void) => (await request(route, data, guard)).json();
  async function health() {
    const h = await json("/healthz");
    check(h.ok === true && h.service === "acp-runtime" && (h.instance_role === "test" || h.instance_role === "isolated"), "acp_role");
  }

  function master(graph: any) {
    const nodes = graph.nodes.filter((n: { id: string }) => n.id === nodeId);
    check(graph.project_id === projectId && nodes.length === 1 && nodes[0].kind === "tool" &&
      nodes[0].params.type_id === "tool.audio.master" &&
      (nodes[0].type_id === undefined || nodes[0].type_id === "tool.audio.master"), "acp_node");
  }
  function local(snapshot: any) {
    const place = snapshot.execution_placement;
    check(same(snapshot.input_material_ids, inputs) && snapshot.expected_run_count === 1 &&
      snapshot.foreground_local === false && place.processing_class === "local_processing" && place.backend === "comfyui" &&
      place.policy === "local_required_cloud_first_v1" && digest.test(snapshot.node_hash) &&
      Number.isSafeInteger(snapshot.graph_revision), "acp_snapshot");
  }

  // Only an explicit, scoped miss allows a new write. A missing route is never a miss.
  async function binding(previous?: Outcome) {
    const result = await json(nodePath + "/jobs/lookup", body);
    check(result.schema === "acp-graph-job-lookup-v1" && result.project_id === projectId &&
      result.node_id === nodeId && result.idempotency_key === operationId, "acp_identity");
    if (result.match === null) return;
    const { job, snapshot, node_type_id } = result.match;
    check(node_type_id === "tool.audio.master", "acp_node");
    local(snapshot);
    const jobId = key(job.job_id);
    identity(job, jobId);
    if (previous?.evidence) check(previous.evidence.jobId === jobId &&
      previous.evidence.nodeHash === snapshot.node_hash, "acp_identity");
    return { jobId, snapshot };
  }

  async function material(id: string, runId?: string, report = false) {
    const route = "/materials-v2/" + key(id);
    const info = await json(route);
    check(info.project_id === projectId && info.material_id === id && digest.test(info.sha256) &&
      info.type_id === (report ? "structured-data" : "audio") && Number.isSafeInteger(info.size_bytes) && info.size_bytes > 0 &&
      info.size_bytes <= (report ? 1024 * 1024 : 256 * 1024 * 1024), "acp_material");
    if (runId) {
      const lineage = await json(route + "/lineage");
      check(lineage.material_id === id && lineage.produced_by === runId &&
        same(lineage.derived_from, [sourceId]) && same(lineage.input_bindings, inputs), "acp_lineage");
    } else check(info.sha256 === sourceSha256, "acp_source");
    const res = await request("/materials/" + id + "/download");
    check(res.body, "acp_download");
    const hasher = createHash("sha256"), chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      check(size <= info.size_bytes, "acp_size");
      hasher.update(chunk);
      if (report) chunks.push(chunk);
    }
    const hash = hasher.digest("hex");
    check(size === info.size_bytes && hash === info.sha256, "acp_digest");
    return { hash, content: report ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined };
  }

  function identity(job: any, jobId: string) {
    check(job.job_id === jobId && job.project_id === projectId && job.node_id === nodeId, "acp_identity");
  }
  async function verifyRun(job: any, nodeHash: string) {
    check(Array.isArray(job.run_ids) && job.run_ids.length === 1, "acp_run");
    const runId = key(job.run_ids[0]);
    const run = await json("/graph/node-runs/" + runId);
    check(run.node_run_id === runId && run.project_id === projectId && run.node_id === nodeId &&
      run.status === job.status && run.node_hash === nodeHash && same(JSON.parse(run.inputs_json), inputs) &&
      same(JSON.parse(run.outputs_json), job.outputs), "acp_run");
    return runId;
  }
  async function observe(previous?: Outcome, cancel?: () => void, submitted?: { jobId?: string; snapshot: object }): Promise<Outcome> {
    const link = await binding(previous);
    check(link, "acp_missing");
    const { jobId, snapshot } = link;
    if (submitted) check((!submitted.jobId || submitted.jobId === jobId) && same(submitted.snapshot, snapshot), "acp_changed");
    const route = "/graph/jobs/" + jobId;
    let job = await json(route);
    identity(job, jobId);
    if (cancel && (job.status === "queued" || job.status === "running")) {
      check(same(await binding(previous), link), "acp_changed");
      identity(await json(route + "/cancel", {}, cancel), jobId);
      job = await json(route);
      identity(job, jobId);
    }
    const evidence = { ...plan, jobId, nodeHash: snapshot.node_hash, jobStatus: job.status };
    if (job.status === "failed") return { status: "failed", evidence, exception: "acp_failed" };
    if (job.status === "canceled") {
      check(same(job.outputs, {}) && Array.isArray(job.run_ids), "acp_outputs");
      const runId = job.run_ids.length ? await verifyRun(job, snapshot.node_hash) : null;
      return { status: "cancelled", evidence: { ...evidence, runId } };
    }
    if (job.status !== "succeeded") {
      check(["queued", "running", "reconciling"].includes(job.status), "acp_status");
      return { status: cancel || previous?.status === "cancel_requested" ? "cancel_requested" : "running", evidence };
    }

    const runId = await verifyRun(job, snapshot.node_hash);
    const audioId = key(job.outputs.audio), reportId = key(job.outputs.report);
    check(same(job.outputs, { audio: audioId, report: reportId }), "acp_outputs");
    const provider = await json(route + "/provider-tasks");
    identity(provider, jobId);
    const task = provider.tasks[0];
    check(provider.tasks.length === 1 && task.node_run_id === runId && task.run_status === "succeeded" &&
      task.provider === null && task.external_task_id === null, "acp_external");
    const { hash: audioSha256 } = await material(audioId, runId);
    const { hash: reportSha256, content: r } = await material(reportId, runId, true);
    const { output, targets, measured_output: measured } = r;
    check(r.schema_version === 1 && r.processing === "ffmpeg.two_pass_loudnorm" && r.two_pass_loudnorm === true &&
      r.source_material_id === sourceId && r.source_sha256 === sourceSha256 && r.output_sha256 === audioSha256 &&
      r.measured_validation_passed === true && r.full_decoded_samples_preserved === true &&
      r.business_stage3_approved === false && r.requires_review === true &&
      output.bits === 24 && output.sample_rate === 48000 && output.codec === "pcm_s24le" &&
      Number.isSafeInteger(output.samples) && output.samples > 0 && output.samples === r.expected_output_samples &&
      [targets.integrated_lufs, targets.true_peak_dbtp, measured.integrated_lufs, measured.true_peak_dbtp].every(Number.isFinite) &&
      Math.abs(measured.integrated_lufs - targets.integrated_lufs) <= 0.5 &&
      measured.true_peak_dbtp <= targets.true_peak_dbtp + 0.1, "acp_report");
    const proof = { ...evidence, runId, audioId, audioSha256, reportId, reportSha256, samples: output.samples,
      integratedLufs: measured.integrated_lufs, truePeakDbtp: measured.true_peak_dbtp, requiresReview: true };
    if (previous?.status === "completed") check(same(previous.evidence, proof), "acp_changed");
    return { status: "completed", evidence: proof };
  }

  async function start(checkAccess: () => void) {
    if (await binding()) return observe();
    const graph = await json(graphPath);
    master(graph);
    const quote = await json(nodePath + "/paid-quote", body);
    check(quote.schema === "acp-paid-quote-v1" && quote.project_id === projectId && quote.node_id === nodeId &&
      quote.idempotency_key === operationId && quote.paid === false && quote.expected_submissions === 0, "acp_paid");
    const snapshot = await json(nodePath + "/run-snapshot");
    local(snapshot);
    check(snapshot.graph_revision === graph.revision, "acp_changed");
    let dispatched = false, job;
    try {
      job = await json(nodePath + "/jobs", body, () => { checkAccess(); dispatched = true; });
    } catch (error) {
      if (!dispatched) throw error;
      // A lost reply can hide a committed job. Read it back once, never repeat the POST.
      return observe(undefined, undefined, { snapshot });
    }
    const jobId = key(job.job_id);
    identity(job, jobId);
    return observe(undefined, undefined, { jobId, snapshot });
  }
  return { health, source: () => material(sourceId), start, observe };
}

export const acp: Adapter = {
  validate: masterPlan,
  async run(plan, operationId, signal, checkAccess) {
    const s = session(plan, operationId, signal);
    await s.health();
    await s.source();
    return s.start(checkAccess);
  },
  async inspect(plan, operationId, previous) {
    const s = session(plan, operationId);
    await s.health();
    await s.source();
    return s.observe(previous);
  },
  async cancel(plan, operationId, checkAccess, previous) {
    const s = session(plan, operationId);
    await s.health();
    await s.source();
    return s.observe(previous, checkAccess);
  },
};
