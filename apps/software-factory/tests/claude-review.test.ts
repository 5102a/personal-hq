import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { backoffMs, reviewLimits, runReview } from "../src/adapters/claude-review.js";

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
