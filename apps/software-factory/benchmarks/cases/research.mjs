const check = `import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { default: report } = await import(pathToFileURL(resolve(process.argv[2], "src/report.mjs")).href);
`;

export const cases = [
  {
    id: "compat-matrix",
    goal: "Compare the two embedded offline API contracts for clients migrating from A to B.",
    requirements: [
      "Only edit src/report.mjs. Export a default object { rows } containing one [topic, verdict, A_ref, B_ref] array per A clause in A order. Use the exact topic and clause IDs from the notes.",
      "Use 'breaking' if B rejects any previously valid input or permits an output or behavior A ruled out. Use 'compatible' if all A clients retain their guarantees. Evaluate each topic independently.",
      "Override both verdicts with 'unknown' if B is silent or explicitly leaves the guarantee unspecified. Cite the B clause even if it states uncertainty. Use null only for an absent clause. Ignore B-only topics.",
    ],
    files: {
      "src/report.mjs": `/*
API A (stable)
A1 limit: accepts integer page sizes 1 through 100 inclusive.
A2 key: client may omit the request key.
A3 state: replies contain exactly one of "open", "done".
A4 total: reply includes a nonnegative integer, never null.
A5 order: results sorted newest first, ties in ascending ID order.
A6 retry: exactly one retry after a timeout.
A7 cache: retained for at least 30 minutes.
A8 cursor: accepts a string token or null.
A9 format: every success body is JSON.

API B (release)
B1 state: replies contain exactly one of "open", "done", "paused".
B2 limit: accepts integers from 1 to 101, upper endpoint excluded.
B3 format: success bodies are JSON. Error bodies may be text.
B4 cursor: accepts a string token only.
B5 key: optional on reads, mandatory on writes. Both are supported in A and B.
B6 total: always present, a nonnegative integer or null.
B7 cache: retained for no less than one hour.
B8 order: newest first, tie ordering unspecified.
B9 trace: optional diagnostic header.
*/
export default { rows: [] };
`,
    },
    smoke: check + `
assert.equal(report.rows.length, 9);
assert.deepEqual(report.rows[0], ["limit", "compatible", "A1", "B2"]);
assert.ok(report.rows.some(row => row[1] === "breaking"));
`,
    holdout: check + `
assert.deepEqual(report.rows, [
  ["limit", "compatible", "A1", "B2"],
  ["key", "breaking", "A2", "B5"],
  ["state", "breaking", "A3", "B1"],
  ["total", "breaking", "A4", "B6"],
  ["order", "unknown", "A5", "B8"],
  ["retry", "unknown", "A6", null],
  ["cache", "compatible", "A7", "B7"],
  ["cursor", "breaking", "A8", "B4"],
  ["format", "compatible", "A9", "B3"],
]);
`,
  },
  {
    id: "incident-timeline",
    goal: "Reconstruct the r7 incident from the embedded offline logs, keeping hypotheses separate from observed events.",
    requirements: [
      "Only edit src/report.mjs. Export a default object { events, firstFailure, hypotheses }. Use only request r7. Each row starts with a unique source ID.",
      "events must include every observed r7 record as [source ID, UTC time, status]. Copy status exactly and format UTC as YYYY-MM-DDTHH:mm:ss.sssZ. Sort by instant then source ID ascending.",
      "firstFailure is the source ID of the earliest observed FAIL, ignoring WARN and all guesses. hypotheses is an array of r7 GUESS source IDs only, sorted by ID. Never promote a guess to an observation.",
    ],
    files: {
      "src/report.mjs": `/*
ID   local timestamp                request kind  status   detail
L09  2025-03-01T05:30:00.100+05:30  r7      OBS   FAIL     proxy_timeout
L02  2025-02-28T15:59:59.900-08:00  r7      OBS   WARN     queue_age
L12  2025-03-01T00:00:02.000Z       r7      GUESS FAIL     stale_route
L05  2025-03-01T08:00:00.100+08:00  r7      OBS   FAIL     shard_timeout
L01  2025-03-01T00:00:00.001Z       r70     OBS   FAIL     bad_request
L04  2025-02-28T20:30:00.050-03:30  r7      OBS   FAIL     read_timeout
L07  2025-03-01T00:00:00.010Z       r7      GUESS FAIL     overload
L03  2025-03-01T05:44:58.800+05:45  r7      OBS   START    accepted
L10  2025-02-28T19:00:01.005-05:00  r7      OBS   OK       retry_ok
L06  2025-03-01T01:00:01.000+01:00  r7      OBS   RETRY    sent
L08  2025-02-28T23:59:57.000Z       r8      GUESS FAIL     clock_skew
*/
export default { events: [], firstFailure: null, hypotheses: [] };
`,
    },
    smoke: check + `
assert.equal(report.events.length, 7);
assert.deepEqual(report.events.at(-1), ["L10", "2025-03-01T00:00:01.005Z", "OK"]);
assert.equal(report.hypotheses.length, 2);
`,
    holdout: check + `
assert.equal(report.firstFailure, "L04");
assert.deepEqual(report.hypotheses, ["L07", "L12"]);
assert.deepEqual(report.events, [
  ["L03", "2025-02-28T23:59:58.800Z", "START"],
  ["L02", "2025-02-28T23:59:59.900Z", "WARN"],
  ["L04", "2025-03-01T00:00:00.050Z", "FAIL"],
  ["L05", "2025-03-01T00:00:00.100Z", "FAIL"],
  ["L09", "2025-03-01T00:00:00.100Z", "FAIL"],
  ["L06", "2025-03-01T00:00:01.000Z", "RETRY"],
  ["L10", "2025-03-01T00:00:01.005Z", "OK"],
]);
`,
  },
];
