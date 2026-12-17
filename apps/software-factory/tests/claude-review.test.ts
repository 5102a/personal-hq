import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { backoffMs, diagnoseReviewDecisionFailure, reviewLimits, runReview } from "../src/adapters/claude-review.js";

const policy = { idleMs: 600, deadlineMs: 5000, retries: 3, baseMs: 25 };
const delta = 'console.log(JSON.stringify({type:"stream_event",event:{type:"content_block_delta",delta:"private-body"}}))';
function reply(approved: boolean | string, overrides = {}) {
  return "console.log(" + JSON.stringify(JSON.stringify({
    type: "result", subtype: "success", is_error: false, permission_denials: [],
    structured_output: { approved, summary: "done", blockers: approved ? [] : ["fix"], suggestions: [] },
    ...overrides,
  })) + ")";
}
function simulate(scripts: string[], limits = policy) {
  let index = 0;
  const logs: Array<{ event: string; reason?: string; delayMs: number; elapsedMs: number }> = [];
  const result = runReview(() => {
    const script = scripts[index++];
    assert.ok(script, "unexpected retry");
    return spawn(process.execPath, ["-e", "process.stdin.resume();" + script], { detached: true, windowsHide: true });
  }, "review", limits, line => {
    assert.doesNotMatch(line, /private-body/);
    logs.push(JSON.parse(line));
  });
  return { result, logs, count: () => index };
}
const silent = "setInterval(()=>{},1000)";
const error = (message: string) => "console.error(" + JSON.stringify(message) + ");process.exitCode=1";

test("review defaults, finite bounds and exponential jitter", () => {
  assert.deepEqual(reviewLimits({}), { idleMs: 360000, deadlineMs: 1800000, retries: 3, baseMs: 30000 });
  assert.equal(reviewLimits({ SF_REVIEW_RETRIES: "0" }).retries, 0);
  for (const value of ["-1", "1.5", "Infinity", "0", "86401"]) {
    assert.throws(() => reviewLimits({ SF_REVIEW_IDLE_SEC: value }));
  }
  for (let i = 0; i < 3; i++) {
    const delay = backoffMs(30000, i);
    assert.ok(delay >= 24000 * 2 ** i && delay <= 36000 * 2 ** i);
  }
});

test("slow-stream keeps review alive past idle and accepts only the final decision", async () => {
  const script = `const t=setInterval(()=>{${delta}},100);setTimeout(()=>{clearInterval(t);${reply(false)}},950)`;
  const trial = simulate([script]);
  assert.equal((await trial.result).approved, false);
  assert.equal(trial.count(), 1);
  assert.ok(trial.logs.at(-1)!.elapsedMs >= 950);
});

test("retry-backoff handles owned idle timeout, 429 and connection failure before success", async () => {
  const trial = simulate([silent, error("HTTP 429"), error("ECONNRESET"), reply(true)]);
  assert.equal((await trial.result).approved, true);
  const waits = trial.logs.filter(x => x.event === "backoff");
  assert.deepEqual(waits.map(x => x.reason), ["idle_timeout", "rate_limit", "transient"]);
  waits.forEach((w, i) => {
    assert.ok(w.delayMs >= 20 * 2 ** i && w.delayMs <= 30 * 2 ** i);
    assert.ok(trial.logs.filter(x => x.event === "start")[i+1]!.elapsedMs >= w.elapsedMs + w.delayMs - 2);
  });
});

test("deadline-exhausted stops active streams and never starts an over-budget retry", async () => {
  for (const script of [`setInterval(()=>{${delta}},50)`, error("HTTP 503")]) {
    const trial = simulate([script], { ...policy, deadlineMs: 500, baseMs: 1000 });
    await assert.rejects(trial.result, /review_timeout_exhausted/);
    assert.equal(trial.count(), 1);
  }
  const trial = simulate([silent, silent], { ...policy, idleMs: 150, retries: 1 });
  await assert.rejects(trial.result, /review_timeout_exhausted/);
  assert.equal(trial.count(), 2);
});

test("non-retryable auth, parameters, malformed or denied decisions and unowned signal", async () => {
  for (const script of [error("HTTP 401"), error("invalid argument"), reply("false"), reply(true, { permission_denials: [{}] }),
    reply(true) + ";" + reply(false), 'console.log("invalid")', "process.exitCode=143", reply(true) + ";process.exitCode=1"]) {
    const trial = simulate([script]);
    await assert.rejects(trial.result, /review_(rejected|invalid_decision|invalid_stream|interrupted|provider_failed)/);
    assert.equal(trial.count(), 1);
  }
});

test("system chatter cannot extend idle and a retry does not reuse partial decisions", async () => {
  const trial = simulate([reply(true) + '; setInterval(()=>console.log(JSON.stringify({type:"system",subtype:"status"})),25)', reply(false)]);
  assert.equal((await trial.result).approved, false);
  assert.equal(trial.count(), 2);
});

test("provider retry exhaustion is bounded and auth takes precedence over 429", async () => {
  const limited = simulate([error("HTTP 429"), error("HTTP 429")], { ...policy, retries: 1 });
  await assert.rejects(limited.result, /review_retry_exhausted:rate_limit/);
  assert.equal(limited.count(), 2);
  const invalid = simulate([error("HTTP 401 after 429")]);
  await assert.rejects(invalid.result, /review_rejected/);
  assert.equal(invalid.count(), 1);
});

test("invalid review decisions stay fail-closed and log desensitized diagnostics", async () => {
  const secretToken = "TOP_SECRET_REVIEW_BODY_12345";
  const validResultJson = JSON.stringify({
    approved: true,
    summary: secretToken,
    blockers: [],
    suggestions: [],
  });

  // 1. Empty structured_output object alongside valid result must stay fail-closed and never leak result text
  const emptyObjDiag = diagnoseReviewDecisionFailure({
    structured_output: {},
    result: validResultJson,
  });
  assert.equal(emptyObjDiag.source, "structured_output");
  assert.equal(emptyObjDiag.emptyStructuredWithResult, true);
  assert.equal(emptyObjDiag.errorKind, "empty_structured_with_result");

  const conflictScript = "console.log(" + JSON.stringify(JSON.stringify({
    type: "result", subtype: "success", is_error: false, permission_denials: [],
    structured_output: {},
    result: validResultJson,
  })) + ")";
  const conflictLogs: string[] = [];
  await assert.rejects(
    runReview(
      () => spawn(process.execPath, ["-e", "process.stdin.resume();" + conflictScript], { detached: true, windowsHide: true }),
      "review",
      policy,
      (line) => conflictLogs.push(line)
    ),
    /review_invalid_decision/
  );
  for (const line of conflictLogs) {
    assert.doesNotMatch(line, new RegExp(secretToken));
  }
  const diagLine = conflictLogs.map((l) => JSON.parse(l)).find((e) => e.event === "invalid_decision_diag");
  assert.ok(diagLine, "expected invalid_decision_diag event");
  assert.equal(diagLine.errorKind, "empty_structured_with_result");
  assert.equal(diagLine.emptyStructuredWithResult, 1);

  // 2. Null structured_output alongside valid result must also fail-closed
  const nullStructDiag = diagnoseReviewDecisionFailure({
    structured_output: null,
    result: validResultJson,
  });
  assert.equal(nullStructDiag.emptyStructuredWithResult, true);
  assert.equal(nullStructDiag.errorKind, "empty_structured_with_result");

  // 3. Approved with blockers
  const contradictionDiag = diagnoseReviewDecisionFailure({
    structured_output: { approved: true, summary: secretToken, blockers: ["blocking-issue"], suggestions: [] },
  });
  assert.equal(contradictionDiag.errorKind, "approved_with_blockers");
  assert.deepEqual(contradictionDiag.missingFields, []);
  assert.deepEqual(contradictionDiag.invalidFields, []);

  // 4. Schema mismatch reports only schema field names and extra count, never raw values or extra key names
  const mismatchDiag = diagnoseReviewDecisionFailure({
    result: JSON.stringify({ approved: "yes", summary: "", [secretToken]: "value" }),
  });
  assert.equal(mismatchDiag.errorKind, "schema_mismatch");
  assert.deepEqual(mismatchDiag.missingFields, ["blockers", "suggestions"]);
  assert.deepEqual(mismatchDiag.invalidFields, ["approved", "summary"]);
  assert.equal(mismatchDiag.extraFieldCount, 1);
  assert.doesNotMatch(JSON.stringify(mismatchDiag), new RegExp(secretToken));

  // 5. Invalid JSON string
  const badJsonDiag = diagnoseReviewDecisionFailure({ result: `not-json-${secretToken}` });
  assert.equal(badJsonDiag.errorKind, "invalid_json");
  assert.doesNotMatch(JSON.stringify(badJsonDiag), new RegExp(secretToken));
});
