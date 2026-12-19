import assert from "node:assert/strict";
import { test } from "node:test";
import { resumeHost, resumeResult } from "../src/resume-host.ts";

const context = { eventId: "evt-1", goal: "review", acceptance: "complete",
  steps: [{ name: "review", system: "sf", state: "ready", proof: "" }], next: 0 };
const nonce = "a".repeat(32);
const digest = "b".repeat(64);

test("resume projects only verified fields and rejects uncorrelated receipts", () => {
  const raw = JSON.stringify({ nonce, echo: nonce, usage: { input_tokens: 12, output_tokens: 4 },
    total_cost_usd: 0.02, extra: "discard" });
  assert.deepEqual(resumeResult(raw, context.eventId, digest), { ack: "evt-1", decision: "advance",
    contextDigest: digest, nonce, inputTokens: 12, outputTokens: 4, costUsd: 0.02 });
  for (const value of ["secret", "{}", JSON.stringify({ nonce, echo: "secret" }),
    JSON.stringify({ nonce: "", echo: "" })]) {
    assert.throws(() => resumeResult(value, context.eventId, digest), /^Error: resume_response$/);
  }
});

test("resume fails before spawn on extra context, invalid step or executable", async () => {
  const cfg = { pythonw: "pythonw.exe", claude: "claude.exe" };
  for (const input of [{ ...context, secret: "extra" }, { ...context, next: 1 },
    { ...context, steps: [{ ...context.steps[0]!, secret: "extra" }] }]) {
    await assert.rejects(resumeHost(cfg, input), /resume_context/);
  }
  await assert.rejects(resumeHost(cfg, context), /resume_config/);
});
