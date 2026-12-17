import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  agyUsesHeadlessPermissionContract,
  detectAgyHeadlessDenial,
  parseAgyVersion,
  unwrapAgyEnvelopeText,
  AgyHeadlessPermissionError,
} from "../src/adapters/agy-contract.js";
import { unwrapCliTextOutput } from "../src/adapters/local-cli-adapter.js";

// Real envelope captured 2026-12-16 against agy 1.5.32 (direct and under a
// sandbox-exec profile; both identical). exit code was 0 and
// status SUCCESS, but the tool call was auto-denied and response stayed empty.
const deniedEnvelope = {
  conversation_id: "0f94fadd-3ed3-4801-a0d0-9b16847b97fb",
  status: "SUCCESS",
  response: "",
  duration_seconds: 7.55,
  num_turns: 1,
  usage: { input_tokens: 20013, output_tokens: 561 },
  denied_actions: [{ action: "command", display_name: "Bash" }],
};

const permissionDenialsEnvelope = {
  status: "SUCCESS",
  response: "",
  permission_denials: [{ tool: "Read", reason: "headless" }],
};

// Successful strict-structured run (case D/E from the reproduction matrix).
const successEnvelope = {
  conversation_id: "d-ok",
  status: "SUCCESS",
  response: JSON.stringify({
    summary: "inspect",
    steps: ["read README"],
    plannedFiles: ["README.md"],
    risks: [],
  }),
  denied_actions: [],
};

const structuredOutputEnvelope = {
  status: "SUCCESS",
  response: "",
  structured_output: { summary: "s", steps: ["a"], plannedFiles: [], risks: [] },
};

describe("agy 1.5.32 headless contract", () => {
  it("parses versions and gates the contract threshold", () => {
    assert.deepEqual(parseAgyVersion("agy version 1.5.32")?.raw, "1.5.32");
    assert.equal(agyUsesHeadlessPermissionContract("1.5.32"), true);
    assert.equal(agyUsesHeadlessPermissionContract("1.6.0"), true);
    assert.equal(agyUsesHeadlessPermissionContract("1.5.31"), false);
    assert.equal(agyUsesHeadlessPermissionContract("1.4.9"), false);
    assert.equal(parseAgyVersion("unknown"), null);
    assert.equal(agyUsesHeadlessPermissionContract("not-a-version"), false);
  });

  it("detects the empty-response denied_actions envelope", () => {
    const denial = detectAgyHeadlessDenial(deniedEnvelope);
    assert.ok(denial);
    assert.deepEqual(denial?.deniedActions, deniedEnvelope.denied_actions);
    assert.equal(denial?.emptyOutput, true);
  });

  it("detects permission_denials even without denied_actions", () => {
    const denial = detectAgyHeadlessDenial(permissionDenialsEnvelope);
    assert.ok(denial);
    assert.equal(denial?.permissionDenials.length, 1);
  });

  it("does not flag a successful envelope (empty denied list + text)", () => {
    assert.equal(detectAgyHeadlessDenial(successEnvelope), null);
    assert.equal(detectAgyHeadlessDenial({ status: "SUCCESS", response: "{}" }), null);
  });

  it("recognises structured_output as usable payload", () => {
    assert.equal(detectAgyHeadlessDenial(structuredOutputEnvelope), null);
  });

  it("unwrap throws an actionable AgyHeadlessPermissionError on the real failure", () => {
    assert.throws(
      () => unwrapAgyEnvelopeText(JSON.stringify(deniedEnvelope)),
      (err: unknown) => {
        assert.ok(err instanceof AgyHeadlessPermissionError);
        assert.equal(err.code, "AGY_HEADLESS_PERMISSION_DENIED");
        const message = err.message;
        assert.match(message, /denied_actions/);
        assert.match(message, /--dangerously-skip-permissions/);
        assert.match(message, /permissions\.allow/);
        assert.match(message, /Bash|command/);
        return true;
      }
    );
  });

  it("adapter unwrapCliTextOutput preserves the historical denied_actions signal", () => {
    assert.throws(
      () => unwrapCliTextOutput(JSON.stringify(deniedEnvelope)),
      /denied_actions/
    );
  });

  it("unwrap returns inner JSON text for successful result/response/text shapes", () => {
    const inner = '{"summary":"ok"}';
    assert.equal(unwrapAgyEnvelopeText(JSON.stringify({ result: inner })), inner);
    assert.equal(unwrapAgyEnvelopeText(JSON.stringify({ response: inner })), inner);
    assert.equal(unwrapAgyEnvelopeText(JSON.stringify({ text: inner })), inner);
    // Non-JSON stdout is returned verbatim.
    assert.equal(unwrapAgyEnvelopeText("plain narration"), "plain narration");
  });

  it("throws on is_error envelopes", () => {
    assert.throws(
      () => unwrapAgyEnvelopeText(JSON.stringify({ is_error: true, error: "boom" })),
      /boom/
    );
  });
});
