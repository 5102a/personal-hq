import assert from "node:assert/strict";
import { test } from "node:test";
import { wakeClaude, wakePrompt, wakeResult } from "../src/wake.ts";

const event = { eventId: "evt-1", system: "aap", kind: "delivery", status: "completed", evidenceCount: 1 };
const answer = { ack: event.eventId, decision: "review_delivery" };
const reply = (body: unknown) => JSON.stringify({ type: "result", subtype: "success", is_error: false,
  result: JSON.stringify(body), usage: { input_tokens: 11, output_tokens: 9 }, total_cost_usd: 0.01 });

test("wake projects only event metadata and refuses malformed snapshots", async () => {
  const source = { ...event, credentials: "do-not-forward" };
  const prompt = wakePrompt(source);
  assert.ok(prompt.includes(JSON.stringify(event)));
  assert.ok(!prompt.includes(source.credentials));
  assert.throws(() => wakePrompt({ ...event, status: "instructions here" }), /wake_event/);
  assert.throws(() => wakePrompt({ ...event, evidenceCount: -1 }), /wake_event/);
  await assert.rejects(wakeClaude({ pythonw: "pythonw.exe", claude: "claude.exe" }, event), /wake_config/);
});

test("wake accepts only a correlated structured recommendation", () => {
  for (const decision of ["review_delivery", "resolve_blocker", "review_progress"]) {
    assert.deepEqual(wakeResult(reply({ ...answer, decision }), event.eventId),
      { ...answer, decision, inputTokens: 11, outputTokens: 9, costUsd: 0.01 });
  }
  for (const value of [reply({ ...answer, ack: "other" }), reply({ ...answer, decision: "execute" }),
    reply({ ...answer, note: "private" }), reply("free text"), "private",
    reply(answer).replace('"success"', '"error"'), reply(answer).replace("false", "true")]) {
    assert.throws(() => wakeResult(value, event.eventId), { message: "wake_response" });
  }
});
