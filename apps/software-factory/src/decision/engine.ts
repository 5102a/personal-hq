import crypto from "node:crypto";
import type {
  AdrRecord,
  DecisionCombineMode,
  DecisionCondition,
  DecisionDownstreamTolerance,
  DecisionExecutionResult,
  DecisionGateConfig,
  DecisionItemInput,
  DecisionQuestionResult,
  DecisionQuestionSpec,
  DecisionStrategy,
  DecisionUnitConfig,
} from "../types.js";
import { formatAdrsForPrompt } from "../state/adr-store.js";
import {
  type DecisionInvokeOptions,
  type DecisionQuestionTransport,
  invokeDecisionWithFallback,
} from "./protocols.js";

export interface RunDecisionGateOptions {
  gate: DecisionGateConfig;
  units: Record<string, DecisionUnitConfig>;
  /** Single item state (or pass `items` for batch mode). */
  state?: string;
  item?: DecisionItemInput;
  items?: DecisionItemInput[];
  adrs?: AdrRecord[];
  transport?: DecisionQuestionTransport;
  fetchImpl?: typeof fetch;
}

const OTHER_LABEL_PATTERNS = [/^其他$/, /^other$/i, /^unknown$/i, /^不确定$/];

function isOtherLabel(label: string | null | undefined): boolean {
  if (!label) return false;
  const trimmed = label.trim();
  return OTHER_LABEL_PATTERNS.some((re) => re.test(trimmed));
}

function evaluateFastRules(
  gate: DecisionGateConfig,
  item: DecisionItemInput
): { matched: boolean; result?: unknown; reason?: string } {
  for (const rule of gate.fastRules ?? []) {
    if (rule.fieldEquals && item.deterministicFacts) {
      if (item.deterministicFacts[rule.fieldEquals.field] === rule.fieldEquals.value) {
        return {
          matched: true,
          result: rule.result,
          reason: rule.reason ?? `Fast rule '${rule.id}' matched field '${rule.fieldEquals.field}'.`,
        };
      }
    }
    if (rule.matchRegex) {
      try {
        const re = new RegExp(rule.matchRegex, "i");
        if (re.test(item.state)) {
          return {
            matched: true,
            result: rule.result,
            reason: rule.reason ?? `Fast rule '${rule.id}' matched regex.`,
          };
        }
      } catch {
        // ignore invalid regex rule
      }
    }
  }
  return { matched: false };
}

function evaluateCondition(
  cond: DecisionCondition,
  priorById: Map<string, DecisionQuestionResult>
): "satisfied" | "not_applicable" | "blocked" {
  const ref = priorById.get(cond.ref);
  if (!ref || ref.status !== "ok" || ref.needsReview) {
    return "blocked";
  }
  if (cond.op === "eq") {
    const val =
      ref.primitive === "yes_no"
        ? ref.answer
        : ref.primitive === "choose_one"
          ? ref.choice
          : ref.score;
    return val === cond.value ? "satisfied" : "not_applicable";
  }
  if (typeof ref.score !== "number" || typeof cond.value !== "number") {
    return "blocked";
  }
  if (cond.op === "gte") return ref.score >= cond.value ? "satisfied" : "not_applicable";
  if (cond.op === "lt") return ref.score < cond.value ? "satisfied" : "not_applicable";
  return "blocked";
}

function combineBooleanResults(
  results: DecisionQuestionResult[],
  mode: DecisionCombineMode
): { combined: boolean | null; needsReview: boolean } {
  const valid = results.filter((r) => r.status === "ok" && typeof r.answer === "boolean");
  const anyReview = results.some((r) => r.needsReview || r.status !== "ok");
  if (valid.length === 0) return { combined: null, needsReview: true };
  if (mode === "all") {
    return {
      combined: valid.every((r) => r.answer === true),
      needsReview: anyReview || valid.length !== results.length,
    };
  }
  if (mode === "any") {
    return {
      combined: valid.some((r) => r.answer === true),
      needsReview: anyReview,
    };
  }
  if (mode === "consensus") {
    const allTrue = valid.every((r) => r.answer === true);
    const allFalse = valid.every((r) => r.answer === false);
    if (allTrue) return { combined: true, needsReview: anyReview || valid.length !== results.length };
    if (allFalse) return { combined: false, needsReview: anyReview || valid.length !== results.length };
    return { combined: null, needsReview: true };
  }
  // majority / weighted
  const trues = valid.filter((r) => r.answer === true).length;
  const falses = valid.filter((r) => r.answer === false).length;
  const needed = Math.floor(results.length / 2) + 1;
  if (trues >= needed) return { combined: true, needsReview: anyReview };
  if (falses >= needed) return { combined: false, needsReview: anyReview };
  return { combined: null, needsReview: true };
}

/**
 * Topological validation & ordering for S03 multi_select_dag (requires / after constraints).
 */
function orderSelectedCandidates(
  selectedIds: string[],
  candidates: NonNullable<DecisionQuestionSpec["candidates"]>
): { ordered: string[]; valid: boolean; reason?: string } {
  const selectedSet = new Set(selectedIds);
  const byId = new Map(candidates.map((c) => [c.id, c]));

  // Verify `requires` completeness (never silently auto-add missing prerequisites)
  for (const id of selectedIds) {
    const c = byId.get(id);
    if (!c) continue;
    for (const req of c.requires ?? []) {
      if (!selectedSet.has(req)) {
        return {
          ordered: selectedIds,
          valid: false,
          reason: `Selected '${id}' requires prerequisite '${req}' which was not selected.`,
        };
      }
    }
  }

  // Kahn's topological sort using `requires` and `after` edges among selected candidates
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  const priorityIndex = new Map(candidates.map((c, idx) => [c.id, idx]));

  for (const id of selectedIds) {
    inDegree.set(id, 0);
    adj.set(id, []);
  }
  for (const id of selectedIds) {
    const c = byId.get(id);
    if (!c) continue;
    const deps = Array.from(new Set([...(c.requires ?? []), ...(c.after ?? [])])).filter((d) =>
      selectedSet.has(d)
    );
    for (const dep of deps) {
      adj.get(dep)!.push(id);
      inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
    }
  }

  const ready = selectedIds
    .filter((id) => (inDegree.get(id) ?? 0) === 0)
    .sort((a, b) => (priorityIndex.get(a) ?? 0) - (priorityIndex.get(b) ?? 0));
  const ordered: string[] = [];

  while (ready.length > 0) {
    const cur = ready.shift()!;
    ordered.push(cur);
    for (const next of adj.get(cur) ?? []) {
      const deg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, deg);
      if (deg === 0) {
        ready.push(next);
        ready.sort((a, b) => (priorityIndex.get(a) ?? 0) - (priorityIndex.get(b) ?? 0));
      }
    }
  }

  if (ordered.length !== selectedIds.length) {
    return {
      ordered: selectedIds,
      valid: false,
      reason: "Cyclic dependency detected among selected candidates.",
    };
  }
  return { ordered, valid: true };
}

function buildEffectiveState(
  rawState: string,
  adrs: AdrRecord[],
  maxStateChars = 12_000
): string {
  const clippedState =
    rawState.length > maxStateChars ? rawState.slice(0, maxStateChars) + "\n...[truncated]" : rawState;
  const adrBlock = formatAdrsForPrompt(adrs, 2800);
  if (!adrBlock) return clippedState;
  return `${clippedState}\n\n${adrBlock}`;
}

async function runPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]!, idx);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * Executes a composable DecisionGate (S01-S09 + custom_graph + batching + ADR injection + tolerance guards).
 * Never launches any heavy CLI Agent / Harness and never auto-approves `gate` or `highRisk` inputs.
 */
export async function executeDecisionGate(
  opts: RunDecisionGateOptions
): Promise<DecisionExecutionResult> {
  const started = Date.now();
  const gate = opts.gate;
  const strategy: DecisionStrategy = gate.strategy ?? "direct";
  const downstream: DecisionDownstreamTolerance = gate.downstream ?? "advisory";
  const minConfidence = gate.minConfidence ?? 0.8;
  const adrs = opts.adrs ?? [];
  const matchedAdrIds = adrs.map((a) => a.id);

  const items: DecisionItemInput[] = opts.items?.length
    ? opts.items
    : opts.item
      ? [opts.item]
      : [{ id: "item-1", state: opts.state ?? "", evidence: "ready" }];

  // Hard safety guard: zero-tolerance gate (permissions/payments/release) or explicit highRisk
  // must NEVER be auto-approved by any semantic model (callsUsed = 0).
  const hasHighRisk = items.some((i) => i.highRisk);
  if (downstream === "gate" || hasHighRisk) {
    return {
      gateId: gate.id,
      unitId: gate.unit,
      strategy,
      downstream,
      status: "blocked_gate",
      decision: null,
      needsReview: true,
      advice: "human_review",
      matchedAdrIds,
      results: [],
      callsUsed: 0,
      elapsedMs: Date.now() - started,
      knownCostUsd: 0,
      reason:
        downstream === "gate"
          ? "Zero-tolerance gate (downstream='gate') requires deterministic checks and human approval; model call budget is 0."
          : "High-risk input escalated directly to human review without auto-decision.",
      createdAt: new Date().toISOString(),
    };
  }

  const maxCallsBudget = gate.batch?.maxCallsBudget ?? 8;
  const parallelism = Math.min(Math.max(1, gate.batch?.parallelism ?? 2), 4);
  const dedupeEnabled = gate.batch?.dedupe !== false;
  const dedupeCache = new Map<string, DecisionQuestionResult[]>();
  let callsUsed = 0;
  let knownCostUsd: number | null = 0;

  const invokeCached = async (
    unitId: string,
    effectiveState: string,
    questions: DecisionQuestionSpec[],
    wave: number
  ): Promise<DecisionQuestionResult[]> => {
    if (questions.length === 0) return [];
    const sig = crypto
      .createHash("sha256")
      .update(JSON.stringify({ unitId, effectiveState, questions }))
      .digest("hex");
    if (dedupeEnabled && dedupeCache.has(sig)) {
      return dedupeCache.get(sig)!;
    }
    if (callsUsed >= maxCallsBudget) {
      return questions.map((q) => ({
        id: q.id,
        primitive: q.primitive,
        status: "blocked",
        wave,
        unitId,
        needsReview: true,
        elapsedMs: 0,
        error: `Decision call budget exhausted (${maxCallsBudget}).`,
      }));
    }
    callsUsed += 1;
    const invokeOpts: DecisionInvokeOptions & { transport?: DecisionQuestionTransport } = {
      minConfidence,
      transport: opts.transport,
      fetchImpl: opts.fetchImpl,
    };
    const { results } = await invokeDecisionWithFallback(
      unitId,
      opts.units,
      effectiveState,
      questions,
      wave,
      invokeOpts
    );
    for (const r of results) {
      if (r.costUsd === null || r.costUsd === undefined) {
        knownCostUsd = null;
      } else if (knownCostUsd !== null) {
        knownCostUsd = Number((knownCostUsd + r.costUsd).toFixed(6));
      }
    }
    if (dedupeEnabled && results.every((r) => r.status === "ok")) {
      dedupeCache.set(sig, results);
    }
    return results;
  };

  // Evaluate a single item according to configured strategy
  const evaluateItem = async (
    item: DecisionItemInput
  ): Promise<{
    itemId: string;
    status: "decided" | "review" | "short_circuited" | "error";
    decision: unknown;
    combined?: boolean | string | null;
    confidence?: number;
    needsReview: boolean;
    results: DecisionQuestionResult[];
    reason: string;
  }> => {
    // 1. Evidence completeness local short-circuit (0 calls)
    if (item.evidence && item.evidence !== "ready") {
      return {
        itemId: item.id,
        status: "short_circuited",
        decision: null,
        needsReview: true,
        results: [],
        reason: `Short-circuited locally because evidence='${item.evidence}'.`,
      };
    }

    // 2. Deterministic fast rules (0ms local short-circuit)
    const fast = evaluateFastRules(gate, item);
    if (fast.matched) {
      return {
        itemId: item.id,
        status: "short_circuited",
        decision: fast.result,
        confidence: 1,
        needsReview: false,
        results: [],
        reason: fast.reason ?? "Matched deterministic fast rule.",
      };
    }

    const effectiveState = buildEffectiveState(item.state, adrs, gate.inputSpec?.maxStateChars);
    const questions = gate.questions ?? [];
    if (questions.length === 0) {
      return {
        itemId: item.id,
        status: "error",
        decision: null,
        needsReview: true,
        results: [],
        reason: "DecisionGate has no questions configured.",
      };
    }

    // Strategy S03: multi_select_dag (concurrent candidate necessity + topological check + optional counterexample wave)
    if (strategy === "multi_select_dag") {
      const q0 = questions[0]!;
      const candidates = (q0.candidates ?? []).filter((c) => c.allowed !== false);
      if (candidates.length === 0) {
        return {
          itemId: item.id,
          status: "review",
          decision: [],
          needsReview: true,
          results: [],
          reason: "No allowed candidates for multi_select_dag.",
        };
      }
      const wave1Questions: DecisionQuestionSpec[] = candidates.map((c) => ({
        id: `need_${c.id}`,
        primitive: "yes_no",
        proposition: `Is capability '${c.id}' (${c.description}) required for this task?`,
      }));
      const wave1 = await invokeCached(q0.unit ?? gate.unit, effectiveState, wave1Questions, 1);
      const anyW1Review = wave1.some((r) => r.status !== "ok" || r.needsReview);
      let selected = candidates
        .filter((c) => wave1.find((r) => r.id === `need_${c.id}`)?.answer === true)
        .map((c) => c.id);

      const allResults = [...wave1];
      // Optional Wave 2 counterexample check ONLY for selected candidates that declare a new exclusion boundary
      const counterQuestions: DecisionQuestionSpec[] = !anyW1Review
        ? candidates
            .filter((c) => selected.includes(c.id) && c.counterexample?.trim())
            .map((c) => ({
              id: `exclude_${c.id}`,
              primitive: "yes_no",
              proposition: `Does exclusion condition apply to '${c.id}': ${c.counterexample}?`,
            }))
        : [];
      if (counterQuestions.length > 0) {
        const wave2 = await invokeCached(q0.unit ?? gate.unit, effectiveState, counterQuestions, 2);
        allResults.push(...wave2);
        const w2Review = wave2.some((r) => r.status !== "ok" || r.needsReview);
        const excluded = new Set(
          wave2
            .filter((r) => r.answer === true)
            .map((r) => r.id.replace(/^exclude_/, ""))
        );
        selected = selected.filter((id) => !excluded.has(id));
        if (w2Review || excluded.size > 0) {
          return {
            itemId: item.id,
            status: "review",
            decision: selected,
            needsReview: true,
            results: allResults,
            reason:
              excluded.size > 0
                ? `Counterexample triggered for [${Array.from(excluded).join(", ")}]; escalated to review.`
                : "Counterexample check requested review.",
          };
        }
      }

      const topo = orderSelectedCandidates(selected, candidates);
      const minC = allResults.reduce<number | undefined>(
        (acc, r) => (typeof r.confidence === "number" ? (acc === undefined ? r.confidence : Math.min(acc, r.confidence)) : acc),
        undefined
      );
      if (anyW1Review || !topo.valid) {
        return {
          itemId: item.id,
          status: "review",
          decision: topo.ordered,
          confidence: minC,
          needsReview: true,
          results: allResults,
          reason: topo.reason ?? "One or more candidate assessments require review.",
        };
      }
      return {
        itemId: item.id,
        status: "decided",
        decision: topo.ordered,
        confidence: minC,
        needsReview: false,
        results: allResults,
        reason: `Selected ${topo.ordered.length} capabilities in valid dependency order.`,
      };
    }

    // Strategy S05: three_view_majority (deliverable + exclusion(inverted) + counterfactual)
    if (strategy === "three_view_majority") {
      const results = await invokeCached(gate.unit, effectiveState, questions, 1);
      const normalized = results.map((r, idx) => {
        const spec = questions[idx];
        if (r.status !== "ok" || typeof r.answer !== "boolean") return r;
        const vote = spec?.invert ? !r.answer : r.answer;
        return { ...r, answer: vote };
      });
      const agg = combineBooleanResults(normalized, "majority");
      const minC = results.reduce<number | undefined>(
        (acc, r) => (typeof r.confidence === "number" ? (acc === undefined ? r.confidence : Math.min(acc, r.confidence)) : acc),
        undefined
      );
      return {
        itemId: item.id,
        status: agg.needsReview || agg.combined === null ? "review" : "decided",
        decision: agg.combined,
        combined: agg.combined,
        confidence: minC,
        needsReview: agg.needsReview || agg.combined === null,
        results,
        reason: agg.needsReview
          ? "Three-view majority flagged review (upstream review priority rule)."
          : `Three-view majority decided ${String(agg.combined)}.`,
      };
    }

    // Strategy S06: counterfactual_verify (Wave 1 direct -> Wave 2 counterfactual only if Wave 1 reliable)
    if (strategy === "counterfactual_verify" && questions.length >= 2) {
      const w1 = await invokeCached(questions[0]!.unit ?? gate.unit, effectiveState, [questions[0]!], 1);
      const r1 = w1[0]!;
      if (r1.status !== "ok" || r1.needsReview || r1.answer === null) {
        return {
          itemId: item.id,
          status: "review",
          decision: r1.answer ?? null,
          confidence: r1.confidence,
          needsReview: true,
          results: w1,
          reason: "Initial verification requires review; skipped counterfactual wave.",
        };
      }
      const w2 = await invokeCached(questions[1]!.unit ?? gate.unit, effectiveState, [questions[1]!], 2);
      const r2 = w2[0]!;
      const all = [...w1, ...w2];
      const cfSupports = questions[1]!.invert ? r2.answer === false : r2.answer === true;
      const consistent = r2.status === "ok" && !r2.needsReview && cfSupports === r1.answer;
      const minC =
        typeof r1.confidence === "number" && typeof r2.confidence === "number"
          ? Math.min(r1.confidence, r2.confidence)
          : r1.confidence;
      return {
        itemId: item.id,
        status: consistent ? "decided" : "review",
        decision: consistent ? r1.answer : null,
        confidence: minC,
        needsReview: !consistent,
        results: all,
        reason: consistent
          ? `Direct + counterfactual checks agreed (${String(r1.answer)}).`
          : "Counterfactual check conflicted or requested review.",
      };
    }

    // Strategy S07/S08/custom_graph/direct/exclusive_route/multi_dimension/anchor_ranking:
    // Wave-based execution honoring `when` conditions, `dependsOn`, and per-question `unit` overrides.
    const priorById = new Map<string, DecisionQuestionResult>();
    const allResults: DecisionQuestionResult[] = [];
    const wave1 = questions.filter((q) => !q.when && (!q.dependsOn || q.dependsOn.length === 0));
    const wave2 = questions.filter((q) => q.when || (q.dependsOn && q.dependsOn.length > 0));

    // Group Wave 1 by target unitId so questions targeting the same unit batch into 1 call
    const byUnitWave1 = new Map<string, DecisionQuestionSpec[]>();
    for (const q of wave1) {
      const uid = q.unit ?? gate.unit;
      const list = byUnitWave1.get(uid) ?? [];
      list.push(q);
      byUnitWave1.set(uid, list);
    }
    const wave1Groups = Array.from(byUnitWave1.entries());
    const wave1Batches = await runPool(wave1Groups, parallelism, ([uid, qs]) =>
      invokeCached(uid, effectiveState, qs, 1)
    );
    for (const batch of wave1Batches) {
      for (const r of batch) {
        priorById.set(r.id, r);
        allResults.push(r);
      }
    }

    // Wave 2: evaluate `when` conditions and `dependsOn`
    if (wave2.length > 0) {
      const runnableByUnit = new Map<string, DecisionQuestionSpec[]>();
      for (const q of wave2) {
        if (q.when) {
          const condState = evaluateCondition(q.when, priorById);
          if (condState !== "satisfied") {
            const skipped: DecisionQuestionResult = {
              id: q.id,
              primitive: q.primitive,
              status: condState === "not_applicable" ? "not_applicable" : "blocked",
              wave: 2,
              needsReview: condState === "blocked",
              elapsedMs: 0,
              reason:
                condState === "not_applicable"
                  ? `Condition ${q.when.ref} ${q.when.op} ${String(q.when.value)} not met.`
                  : `Blocked because prerequisite '${q.when.ref}' was unreliable.`,
            };
            priorById.set(q.id, skipped);
            allResults.push(skipped);
            continue;
          }
        }
        if (q.dependsOn?.length) {
          const blockedDep = q.dependsOn.find((d) => {
            const r = priorById.get(d);
            return !r || r.status !== "ok" || r.needsReview;
          });
          if (blockedDep) {
            const blocked: DecisionQuestionResult = {
              id: q.id,
              primitive: q.primitive,
              status: "blocked",
              wave: 2,
              needsReview: true,
              elapsedMs: 0,
              reason: `Blocked by unreliable dependency '${blockedDep}'.`,
            };
            priorById.set(q.id, blocked);
            allResults.push(blocked);
            continue;
          }
        }
        const uid = q.unit ?? gate.unit;
        const list = runnableByUnit.get(uid) ?? [];
        list.push(q);
        runnableByUnit.set(uid, list);
      }

      const wave2Groups = Array.from(runnableByUnit.entries());
      const wave2Batches = await runPool(wave2Groups, parallelism, ([uid, qs]) =>
        invokeCached(uid, effectiveState, qs, 2)
      );
      for (const batch of wave2Batches) {
        for (const r of batch) {
          priorById.set(r.id, r);
          allResults.push(r);
        }
      }
    }

    // Reorder results to match input question order
    const orderedResults = questions.map((q) => priorById.get(q.id)!).filter(Boolean);
    const activeResults = orderedResults.filter((r) => r.status !== "not_applicable");
    const anyError = activeResults.some((r) => r.status === "error");
    const anyReview = activeResults.some((r) => r.needsReview || r.status === "blocked");
    const minC = activeResults.reduce<number | undefined>(
      (acc, r) => (typeof r.confidence === "number" ? (acc === undefined ? r.confidence : Math.min(acc, r.confidence)) : acc),
      undefined
    );

    // Combine / derive final decision
    let combined: boolean | string | null | undefined;
    let decision: unknown;
    let forceReview = false;
    let reason = "Decision completed.";

    if (gate.combine && activeResults.every((r) => r.primitive === "yes_no")) {
      const agg = combineBooleanResults(activeResults, gate.combine);
      combined = agg.combined;
      decision = agg.combined;
      forceReview = agg.needsReview;
      reason = `Combined (${gate.combine}) => ${String(agg.combined)}.`;
    } else if (orderedResults.length === 1) {
      const r0 = orderedResults[0]!;
      if (r0.primitive === "yes_no") {
        decision = r0.answer ?? null;
      } else if (r0.primitive === "choose_one") {
        decision = r0.choice ?? null;
        if (isOtherLabel(r0.choice)) {
          forceReview = true;
          reason = `Selected fallback category '${r0.choice}'; routed to review.`;
        }
      } else if (r0.primitive === "score_levels") {
        decision = r0.score ?? null;
      }
    } else {
      const mapOut: Record<string, unknown> = {};
      for (const r of orderedResults) {
        if (r.status === "not_applicable") {
          mapOut[r.id] = "not_applicable";
        } else if (r.status === "blocked") {
          mapOut[r.id] = "blocked";
        } else if (r.primitive === "yes_no") {
          mapOut[r.id] = r.answer ?? null;
        } else if (r.primitive === "choose_one") {
          mapOut[r.id] = r.choice ?? null;
          if (isOtherLabel(r.choice)) forceReview = true;
        } else {
          mapOut[r.id] = r.score ?? null;
        }
      }
      decision = mapOut;
    }

    const needsReview = anyError || anyReview || forceReview;
    return {
      itemId: item.id,
      status: anyError ? "error" : needsReview ? "review" : "decided",
      decision,
      combined,
      confidence: minC,
      needsReview,
      results: orderedResults,
      reason: anyError
        ? activeResults.find((r) => r.error)?.error ?? "Decision backend failed."
        : needsReview && reason === "Decision completed."
          ? "Low confidence, ambiguity, or review signal; routed to review."
          : reason,
    };
  };

  // Run single or batch items with bounded concurrency
  const maxItems = gate.batch?.maxItems ?? 8;
  const boundedItems = items.slice(0, maxItems);
  const itemOutcomes = await runPool(boundedItems, parallelism, (it) => evaluateItem(it));

  // Strategy S09: anchor_ranking across multiple items (stable sort + tie/gap check)
  let shortlist: DecisionExecutionResult["shortlist"];
  if (strategy === "anchor_ranking" && itemOutcomes.length > 0) {
    const scored = itemOutcomes
      .map((o) => {
        const firstScore = o.results.find((r) => typeof r.score === "number");
        return {
          label: o.itemId,
          score: firstScore?.score ?? -1,
          confidence: firstScore?.confidence,
          needsReview: o.needsReview,
        };
      })
      .sort((a, b) => b.score - a.score);
    const minScore = gate.outputSpec?.minScore ?? 0;
    const limit = gate.outputSpec?.shortlistLimit ?? scored.length;
    shortlist = scored
      .filter((s) => s.score >= minScore)
      .slice(0, limit)
      .map(({ label, score, confidence }) => ({ label, score, confidence }));
  }

  // Optional shadow comparison (advisory only — NEVER auto-overrides primary result)
  let shadow: DecisionExecutionResult["shadow"];
  if (gate.shadowUnit && opts.units[gate.shadowUnit] && boundedItems.length === 1 && gate.questions?.length) {
    const sStart = Date.now();
    try {
      const effectiveState = buildEffectiveState(boundedItems[0]!.state, adrs, gate.inputSpec?.maxStateChars);
      const { results: sRes } = await invokeDecisionWithFallback(
        gate.shadowUnit,
        opts.units,
        effectiveState,
        gate.questions,
        1,
        { minConfidence, transport: opts.transport, fetchImpl: opts.fetchImpl }
      );
      shadow = {
        unitId: gate.shadowUnit,
        model: sRes[0]?.model,
        decision:
          sRes.length === 1
            ? (sRes[0]!.choice ?? sRes[0]!.answer ?? sRes[0]!.score ?? null)
            : Object.fromEntries(sRes.map((r) => [r.id, r.choice ?? r.answer ?? r.score ?? null])),
        elapsedMs: Date.now() - sStart,
      };
    } catch (err) {
      shadow = {
        unitId: gate.shadowUnit,
        decision: null,
        elapsedMs: Date.now() - sStart,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const primary = itemOutcomes[0]!;
  const isBatch = items.length > 1 || gate.batch?.enabled === true;
  const anyNeedsReview = itemOutcomes.some((o) => o.needsReview);
  const allShortCircuited = itemOutcomes.every((o) => o.status === "short_circuited");
  const anyError = itemOutcomes.some((o) => o.status === "error");

  const finalDecision =
    strategy === "anchor_ranking"
      ? shortlist
      : isBatch
        ? itemOutcomes.map((o) => ({ itemId: o.itemId, decision: o.decision, needsReview: o.needsReview }))
        : primary.decision;

  const routeKey =
    typeof primary.decision === "string" || typeof primary.decision === "boolean"
      ? String(primary.decision)
      : undefined;
  const selectedRoute =
    !anyNeedsReview && routeKey && gate.routeMap ? gate.routeMap[routeKey] : undefined;

  const finalStatus: DecisionExecutionResult["status"] = anyError
    ? "error"
    : allShortCircuited
      ? "short_circuited"
      : anyNeedsReview
        ? "review"
        : "decided";

  const advice: DecisionExecutionResult["advice"] =
    finalStatus === "decided" || (finalStatus === "short_circuited" && !anyNeedsReview)
      ? "proceed"
      : knownCostUsd === null && anyError
        ? "check_usage"
        : gate.onLowConfidence === "escalate_human"
          ? "human_review"
          : "lm_review";

  return {
    gateId: gate.id,
    unitId: gate.unit,
    strategy,
    downstream,
    status: finalStatus,
    decision: finalDecision,
    combined: primary.combined,
    selectedRoute,
    confidence: primary.confidence,
    needsReview: anyNeedsReview,
    advice,
    matchedAdrIds,
    results: primary.results,
    ...(isBatch
      ? {
          batchResults: itemOutcomes.map((o) => ({
            itemId: o.itemId,
            status: o.status,
            decision: o.decision,
            needsReview: o.needsReview,
            results: o.results,
          })),
        }
      : {}),
    ...(shortlist ? { shortlist } : {}),
    ...(shadow ? { shadow } : {}),
    callsUsed,
    elapsedMs: Date.now() - started,
    knownCostUsd,
    reason: primary.reason,
    createdAt: new Date().toISOString(),
  };
}
