# Gateway & model-routing forwarding benchmark (Ref-Dev, provisional)

```text
profile: "ref-dev"
provisional: true
notFormalRefStd: true
```

This document describes a **provisional Ref-Dev** benchmark and gate for "local gateway and model
routing forwarding performance/stability". It is **not** a formal Ref-Std acceptance run and must not
be read as KR2 formal compliance. The evidence JSON is written to a repository-external directory and
is never committed.

Script: `apps/software-factory/scripts/gateway-bench.mjs`
Tests: `apps/software-factory/tests/gateway-bench.test.ts`

## 1. What is measured (real repository boundaries)

There is **no standalone "local gateway" service** in this repository. The benchmark therefore
measures the real boundaries that carry gateway and forwarding traffic:

| Section | Real code path |
|---|---|
| `gateway` | `src/pa/http.ts` `startPaServer` + `src/pa/ledger.ts` `PaLedger` on loopback (ephemeral port), PA v0.11 `get` on a seeded synthetic requirement |
| `modelForwarding` | `src/decision/protocols.ts` `invokeDecisionWithFallback` with an `openai-compatible` DecisionUnit against a loopback OpenAI-compatible endpoint |
| `routing` | `src/optimization/router.ts` `rankTargetsDynamically` (active mode, allowList + denyList guardrails) |
| reassembly | `src/server/index.ts` `startFactoryServer` trace SSE + `src/trace/http.ts` `createTraceStreams` + `src/trace/store.ts` `recordTrace` |
| PA cursor | PA v0.11 `events` operation with `{seq, token}` cursors |
| circuit | `src/runtime/pool-runtime.ts` `GlobalPoolRuntime` |

The loopback OpenAI-compatible endpoint is a **test double for the provider side only**; every gateway,
routing, ledger, trace and decision code path under measurement is the real implementation. No mock is
used to make a threshold pass.

## 2. Protocol facts found while researching the repository

* No event literally named `stream_gap` exists anywhere in `apps/software-factory/src`.
* The equivalent protocol signal is the trace SSE frame `event: coverage` whose payload carries
  `gaps: [{from, to}]` (journal loss detected by `src/trace/store.ts`), plus cursor catch-up through
  `afterSeq` / `Last-Event-ID` (`cursor = max(afterSeq, Last-Event-ID)`).
* The trace stream applies backpressure (`writableNeedDrain` + `catchUp`) and resumes the same batch on
  `drain`; it never drops an event, so **no overflow-triggered gap path exists**.
* The gap flags are derived at runtime rather than hardcoded: `literalStreamGapEventPresent` comes from a
  source probe of `src/trace/http.ts` and `src/trace/store.ts` for a literal `stream_gap`, and
  `overflowInducedGapImplemented` is that probe OR any `gaps` observed in the slow-consumer `coverage`
  frame (`protocol.overflowSignalObserved`).
* PA events paging uses `{seq, token}` cursors; a stale cursor is rejected with `invalid_cursor` (400)
  and a list digest mismatch with `cursor_expired` (410).
* Router contract: `denyList` is honoured even in the fallback chain; `allowList` restricts candidates
  while at least one target remains eligible, and an all-excluded selection falls back to the static
  chain with an explicit `fallbackReason` (`guardrail_fallback_chain_preserved`).

## 3. Preregistered plan

| Item | Value |
|---|---|
| Concurrency levels | 1, 10, 50 |
| Rounds | 3 |
| Samples per round per concurrency | 50 (150 samples per concurrency per section) |
| Request timeout | 2000 ms |
| Warmup requests per section | 5 (not counted) |
| Integrity writes | 20 concurrent `submit` |
| Retry probes | 10 logical reads |
| P95 limits (gateway and model forwarding) | C=1: 25 ms, C=10: 80 ms, C=50: 250 ms |
| Error rate limit | 0 (failed, timed-out and errored samples stay in the distribution) |

The CLI has no knobs for rounds, samples or thresholds; only the exported
`runGatewayBench({ rounds, samplesPerRound })` can be reduced, and such a run is reported as a plan
violation by the gate. Percentiles use nearest rank over **all** samples.

## 4. Gate checks

* `plan_*` — concurrencies and P95 limits must equal the preregistered values exactly; rounds and samples
  per round must be **at least** the preregistered values (a reduced run is reported as a plan violation).
* `gateway_p95_c*`, `gateway_error_rate_c*`, `modelForwarding_p95_c*`, `modelForwarding_error_rate_c*`.
* Hard metrics, all required to be `0`:
  `unsupportedRouteAccepted`, `unauthorizedAccepted`, `silentFallbackSuccesses`, `tokenLeaks`.
* `stream_loss_free`, `stream_duplicate_free`, `gap_signal_emitted`, `cursor_catchup_complete`.
* `circuit_recovered`, `integrity_no_loss`, `retry_amplification_measured`.
* `stream_gap_overflow_signal` — requires an overflow-triggered `stream_gap` (or equivalent) path.
* `reported_gate_consistent` — the gate recorded in the evidence must equal the recomputed gate.

`gate.measuredStatus` reports the verdict over everything measurable; `gate.status` is the overall
verdict and drives the exit code. `--analyze` recomputes every summary and the whole gate from the raw
samples and never trusts the reported numbers. It also derives `unsupportedRouteAccepted`,
`unauthorizedAccepted` and `silentFallbackSuccesses` from `hardMetrics.probes[].accepted` and rejects
evidence (exit code `2`) when the counters disagree or `probes` is empty.

Exit codes: `0` gate pass, `1` gate/threshold fail, `2` argument, environment or unusable evidence.

## 5. Results (Ref-Dev run, repository-external evidence)

Environment: Node v24.19.0, win32 x64, 32 CPUs. Evidence file: `result.json` in a repository-external
directory (path supplied via `--out`, not committed).

| Section | C | n | P50 (ms) | P95 (ms) | P99 (ms) | Max (ms) | Error rate | Connection error rate | Throughput (/s) |
|---|---|---|---|---|---|---|---|---|---|
| gateway | 1 | 150 | 15.2768 | 16.2286 | 17.3203 | 17.5033 | 0 | 0 | 68.0055 |
| gateway | 10 | 150 | 10.1641 | 17.6847 | 18.7597 | 18.8589 | 0 | 0 | 880.6796 |
| gateway | 50 | 150 | 47.7267 | 48.5738 | 48.7248 | 48.7592 | 0 | 0 | 1045.1119 |
| modelForwarding | 1 | 150 | 15.2046 | 15.8908 | 17.2413 | 18.4897 | 0 | 0 | 71.5122 |
| modelForwarding | 10 | 150 | 5.7874 | 18.4167 | 19.2965 | 19.4919 | 0 | 0 | 1297.4477 |
| modelForwarding | 50 | 150 | 33.3389 | 39.71 | 39.7732 | 40.9988 | 0 | 0 | 1303.9022 |
| routing | 1 | 150 | 0.0224 | 0.0702 | 0.1296 | 1.1555 | 0 | 0 | 27290.5902 |
| routing | 10 | 150 | 0.1271 | 0.2349 | 0.3977 | 0.4221 | 0 | 0 | 40551.5004 |
| routing | 50 | 150 | 0.6481 | 1.2088 | 1.2996 | 1.3252 | 0 | 0 | 39128.7335 |

Routing decision latency is measured and reported without a preregistered threshold.

### Hard-metric probes (all rejected, all counts `0`)

| Probe | Category | Observed |
|---|---|---|
| `gateway_missing_token` | unauthorized | HTTP 401 |
| `gateway_wrong_token` | unauthorized | HTTP 401 |
| `gateway_wrong_scope` | unauthorized | HTTP 403 |
| `gateway_unknown_operation` | unsupported route | HTTP 400 |
| `gateway_unknown_path` | unsupported route | HTTP 400 |
| `provider_missing_credentials` | unauthorized | decision result `error`, 1 unauthorized provider request |
| `decision_fallback_disclosure` | silent fallback | `usedUnitId=bench-secondary`, primary attempt recorded as failed |
| `decision_all_units_failed` | silent fallback | all results `error` |
| `decision_empty_content` | silent fallback | result `error` |
| `router_allow_list` | unsupported route | only `bench-primary::m1` selected |
| `router_deny_list` | unsupported route | no target selected |
| `router_fallback_disclosure` | silent fallback | `fallbackReason=guardrail_fallback_chain_preserved` |
| `trace_stream_missing_token` | unauthorized | HTTP 401 |
| `trace_stream_cross_origin` | unauthorized | HTTP 403 |

Token leak scan: the canary set is the PA grant token, the provider bearer token and the
`startFactoryServer` token. Every file of the temporary run root, the serialized evidence JSON and the
printed summary are scanned for them; `tokenLeaks = 0`. Token values are never written to the evidence
JSON or the printed summary.

### Reassembly, cursor and stability

| Measurement | Result |
|---|---|
| Slow consumer (40 events, one large payload, 300 ms read stall) | received 40/40, lost 0, duplicates 0, coverage frame received |
| Cursor catch-up (`Last-Event-ID`) | consumed 1..6, reconnected at cursor 6, received 7..11; 11/11 unique, lost 0, duplicates 0 |
| Journal gap signal | `coverage.gaps = [{from: 2, to: 2}]`, `complete = false`; resume from cursor 3 delivered event 4; 0 fabricated events |
| PA events cursor | page from cursor seq 1 returned `[2]`, tail page empty; stale cursor → HTTP 400 `invalid_cursor` |
| Circuit breaker | blocked with `circuit_open_cooldown`, 14 probe attempts, recovered in 225 ms (failureThreshold 2, backoffBaseMs 200, maxCooldownMs 1000) |
| Retry amplification | healthy 1.0 (10 logical / 10 wire reads); single injected `unavailable` fault 2.0 (1 logical / 2 wire reads) |
| Write integrity | 20 concurrent submits, 20 accepted, lost 0, duplicates 0, contiguous event sequences; the idempotent replay re-reads `ledger.json` after the replay request: 20 write entries before and after, 1 entry for the replayed requirement |

## 6. Verdict

* `gate.measuredStatus = pass` — every measurable check passed.
* `gate.status = fail` — the only violation is `stream_gap_overflow_signal`: the repository has no
  overflow path that emits `stream_gap` or an equivalent, so the provisional threshold cannot be met.
* The run therefore exits with code `1`, and `--analyze` on the evidence reproduces the same verdict.

This is an honest non-compliance, not a threshold adjustment. Nothing was retuned, no sample was
removed and no check was relaxed to obtain a pass.

## 7. Known gaps and follow-up slices

1. **Overflow-induced `stream_gap` is not implemented.** The trace stream applies backpressure and
   resumes on `drain`; the only gap signal is `coverage.gaps` from journal loss. Implementing an
   overflow path plus a literal gap event is a separate slice.
2. **No standalone local gateway service exists.** The measured gateway boundary is the PA v0.11
   loopback HTTP server plus the decision/model forwarding transport.
3. **No preregistered thresholds for circuit recovery time or retry amplification.** They are measured
   and reported; only `recovered === true` and finite measurements are gated.
4. **Token leak scan scope** is the temporary run root, the serialized evidence and the printed
   summary — not the whole repository.
5. The router's all-excluded fallback returns a non-allowlisted static chain by design; it is counted
   as a disclosed fallback (explicit `fallbackReason`), not as an unsupported route.

## 8. Usage

```bash
pnpm --dir apps/software-factory run build
node apps/software-factory/scripts/gateway-bench.mjs --out <new repository-external directory>
node apps/software-factory/scripts/gateway-bench.mjs --analyze <result.json or directory>
pnpm --dir apps/software-factory run test:gateway
```

`--out` must be a new directory outside the repository; the script refuses existing directories and
repository-internal paths. `--analyze` is strictly read-only.

The benchmark is intentionally **not** wired into the existing CI gates; only the lightweight test file
above runs in the normal test suite. That suite also performs a reduced real run (`rounds: 1,
samplesPerRound: 2`): it asserts the deterministic violations (`plan_rounds`, `plan_samples_per_round`,
`stream_gap_overflow_signal`) and tolerates timing-sensitive `gateway_p95_c*` / `modelForwarding_p95_c*`
violations on loaded CI runners (they are still reported and must match `--analyze`), while a synthetic
slow-sample test pins that a P95 overage still fails the gate and `measuredStatus`.
