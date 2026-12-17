import assert from "node:assert/strict";
import { test } from "node:test";

const { label, taskName, eventTitle, outputSummary, failureSummary } =
  await import(new URL("../../web/labels.js", import.meta.url).href);

test("Web uses a scoped work order title without confusing reused IDs", () => {
  const specs = ["one", "two"].map(projectId => ({ projectId, id: "copy", title: projectId + " title" }));
  assert.equal(taskName(specs, { projectId: "two", specId: "copy" }), "two title");
  assert.equal(taskName(specs, { specId: "copy" }), "copy");
  assert.equal(taskName(specs, { projectId: "other", specId: "copy" }), "copy");
  assert.equal(label("paused_for_approval"), "待审批");
  assert.equal(label("unmapped"), "unmapped");
  assert.equal(label("constructor"), "constructor");
});

test("Web summaries distinguish rejection, scope failure and backup routing", () => {
  assert.equal(eventTitle({ type: "review.completed", payload: { approved: false } }), "评审未通过");
  assert.match(eventTitle({ type: "check.completed", payload: { passedCount: 3, totalCount: 3, scopePassed: false } }), /超出范围/);
  assert.match(eventTitle({ type: "provider.invoked", payload: { providerId: "local-agy-build", fallbackIndex: 1 } }), /agy.*备用/);
  assert.equal(failureSummary("Local CLI provider 'local-codex' (codex) timed out after 60s"), "Codex 响应超时");
});

test("Web shows final text instead of JSONL tools or CLI envelopes", () => {
  const tool = JSON.stringify({ item: { type: "command_execution", text: "noise" } });
  const message = JSON.stringify({ item: { type: "agent_message", text: "已修复" } });
  assert.equal(outputSummary([tool, message, tool].join("\n")), "已修复");
  assert.equal(outputSummary(tool), "");
  assert.equal(outputSummary('{"response":"{\\"summary\\":\\"已检查\\"}"}'), "已检查");
  assert.equal(outputSummary("plain text\nmore"), "plain text");
});
