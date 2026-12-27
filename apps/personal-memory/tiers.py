"""Recall-first search profiles. Scores from different models are never averaged."""

import asyncio
import re
from collections import OrderedDict
from time import perf_counter
from typing import NamedTuple

from zleap.sag2.lance import normalize_passage
from zleap.sag2.lexical import LexicalSnapshot, index_tokens

from evidence import clause_groups
from reference import evidence_anchor_depth
from snapshot import passages, sections


def lexical_rows(snap):
    # Reproduce SQLiteIndex.create's three lexical fields and stable passage IDs.
    for passage in passages(snap):
        title = passage.title.strip()
        body = normalize_passage(passage.content)
        yield {
            "source_id": passage.source_id,
            "title": title,
            "content": body,
            "document_body": body,
            "full_doc": f"{title}\n{body}",
            "tokens": [index_tokens(title), [], index_tokens(body)],
        }


class QuestionCache:
    """Bound the number of complete result variants for one exact question."""

    def __init__(self):
        self.results = OrderedDict()
        self.scores = {}
        self.lexical = {}
        self.route_info = {}

    def remember(self, key, result):
        self.results[key] = result
        self.results.move_to_end(key)
        if len(self.results) > 8:
            self.results.popitem(last=False)


class TierSession:
    """One MCP connection, one immutable corpus and up to eight exact questions."""

    def __init__(self):
        self.digest = self.scope = None
        self.questions = OrderedDict()

    def bind(self, digest, snap, provider):
        scope = (
            digest,
            snap.project,
            snap.task,
            provider,
            getattr(provider, "epoch", 0),
        )
        if scope != self.scope:
            self.scope = scope
            self.questions.clear()
            if digest != self.digest:
                self.digest = self.index = self.parents = None

    def question(self, text):
        # The snapshot digest also covers aliases. The original query must match exactly.
        if text not in self.questions:
            self.questions[text] = QuestionCache()
            if len(self.questions) > 8:
                self.questions.popitem(last=False)
        self.questions.move_to_end(text)
        return self.questions[text]

    def prepare(self, index, snap, docs, metrics):
        if self.digest != index.corpus_digest:
            start = perf_counter()
            memory = LexicalSnapshot(list(lexical_rows(snap)))
            if memory.total != index.total:
                raise ValueError("index mismatch")
            self.parents = parent_map(docs)
            self.index = memory
            self.digest = index.corpus_digest
            metrics["index_build_ms"] = round((perf_counter() - start) * 1000)
        return self.index, self.parents


def parent_map(docs):
    return {
        f"{doc.id}:{block.id}": (doc.id, body[0].id)
        for doc in docs
        for block, _, body in sections(doc)
    }


class Tier(NamedTuple):
    candidates: int
    rerank: int
    limit: int


TIERS = {
    "quick": Tier(64, 0, 10),
    "balanced": Tier(64, 16, 10),
    "wide": Tier(256, 0, 20),
    "recall": Tier(256, 32, 10),
}
MODES = (*TIERS, "auto")
_QUESTION_WORDS = frozenset(
    [
        "怎么",
        "如何",
        "是否",
        "这个",
        "现在",
        "如果",
        "暂时",
        "一下",
        "哪些",
        "什么",
        "需要",
        "原来",
        "那次",
        "目前",
        "这次",
        "可以",
        "应该",
        "然后",
        "样子",
        "看看",
        "看下",
        "接下来",
        "接下",
        "下来",
        "并且",
        "相关",
        "哪里",
    ]
)


def split_phrase_supported(phrase, texts):
    """A short mis-segmented Han phrase needs two disjoint matches in one section."""
    if not re.fullmatch(r"[\u4e00-\u9fff]{4,8}", phrase):
        return False
    for text in texts:
        for i in range(len(phrase) - 3):
            first = phrase[i : i + 2]
            if first not in text:
                continue
            for j in range(i + 2, len(phrase) - 1):
                second = phrase[j : j + 2]
                if first != second and second in text:
                    return True
    return False


def auto_route(
    query,
    ranked,
    lexical,
    parents,
    resolution,
    limit,
    *,
    expanded=False,
    evidence=None,
    anchors=(),
    previous=(),
):
    """Judge the visible evidence at a D1 checkpoint, without using answer labels."""
    if resolution in {"unresolved", "change_hint", "route_hint"} or re.search(
        r"冲突|矛盾|不一致|更正|撤回|推翻|截至|截止|回退|回滚", query
    ):
        return "recall", "history_or_uncertain"
    if len(ranked) < limit or limit > TIERS["balanced"].rerank:
        return "recall", "insufficient_parents"

    terms = clause_groups(query) or [
        (query, {w for w in index_tokens(query) if len(w) > 1})
    ]
    if evidence is None:
        texts = [(r["title"] + " " + r["content"]).casefold() for r in ranked[:10]]
    else:
        texts = [
            " ".join([r["title"], *r["heading"], r["text"]]).casefold()
            for r in evidence(ranked)
        ]
    if not texts:
        return "recall", "weak_coverage"

    depth = evidence_anchor_depth(query, resolution, anchors, texts)
    if depth is None:
        return "recall", "missing_anchor"
    front = depth <= 3
    anchored = depth > 0
    found = False
    used_fragment = False
    for phrase, group in terms:
        group = group - _QUESTION_WORDS
        if not group:
            continue
        found = True
        # Count a matched compound once, without also requiring its token fragments.
        compounds = {
            w for w in group if len(w) > 2 and any(w in text for text in texts)
        }
        group = {w for w in group if not any(w != c and w in c for c in compounds)}
        matches = [{word for word in group if word in text} for text in texts]
        best = max(map(len, matches))
        total = len(set.union(*matches))
        minimum = 0.4 if len(terms) > 1 and best >= 2 else 0.5
        if best / len(group) < minimum and total / len(group) < 2 / 3:
            if (
                len(terms) < 2
                or used_fragment
                or not split_phrase_supported(phrase, texts)
            ):
                return "recall", "weak_coverage"
            used_fragment = True
            front = False
        strong = len(set.union(*matches[:3]))
        if strong / len(group) < (0.5 if anchored else 2 / 3):
            front = False
    if not found:
        return "recall", "weak_coverage"
    head = [parents[h["source_id"]] for h in ranked[:3]]
    overlap = len(set(head).intersection(lexical))
    stable = not previous or len(set(head).intersection(previous)) >= 2
    clear = ranked[0]["jev_score"] > ranked[min(9, len(ranked) - 1)]["jev_score"]
    agreement = head[0] == lexical[0] or overlap >= 2
    if (
        front
        and stable
        and clear
        and (agreement or (anchored and overlap))
        and not re.search(r"进展|状态|最新|生效时间", query)
    ):
        return ("wide" if expanded else "quick"), "rank_agreement"
    if not expanded:
        top = {parents[h["source_id"]] for h in ranked[:10]}
        if overlap or lexical[0] in top:
            return "balanced", "verify_order"
        if (
            len(terms) > 1
            and resolution in {"none", "explicit"}
            and top.intersection(lexical)
        ):
            return "balanced", "partial_agreement"
    return "recall", "rank_disagreement"


def fuse(head, scores):
    """Equal weight reciprocal rank fusion, stable on the D1 order for ties."""
    order = sorted(range(len(head)), key=lambda i: -scores[i])
    positions = {i: j + 1 for j, i in enumerate(order)}
    enriched = []
    for i, hit in enumerate(head):
        second = positions[i]
        enriched.append(
            {
                **hit,
                "nemotron_rank": second,
                "rrf": 1 / (10 + i + 1) + 1 / (10 + second),
            }
        )
    return sorted(enriched, key=lambda x: -x["rrf"])


def combine_hits(direct, expanded, limit):
    """Reserve three of four positions for direct matches, including the top hit."""
    if direct:
        # A broad context term must not turn a narrow query into a full-budget scan.
        limit = min(limit, len(direct) + (len(direct) + 2) // 3)
    raw, contextual = iter(direct), iter(expanded)
    selected = {}
    while len(selected) < limit:
        streams = (contextual, raw) if len(selected) % 4 == 1 else (raw, contextual)
        item = next(
            (hit for stream in streams for hit in stream if hit["id"] not in selected),
            None,
        )
        if item is None:
            break
        selected[item["id"]] = item
    return list(selected.values())


def scoring_excerpt(text, terms, size=192):
    """Bound CPU prefill while retaining the densest query window and the lead."""
    if len(text) <= size:
        return text
    windows = range(0, len(text), size // 2 - 16)

    def weight(i):
        fragment = text[i : i + size - 24].casefold()
        return sum(min(len(t), 12) for t in terms if t in fragment)

    pos = max(windows, key=weight)
    if not pos:
        return text[:size]
    return text[:20] + " … " + text[pos : pos + size - 24]


async def run_tier(
    index,
    request,
    parents,
    provider,
    metrics,
    gaps,
    cache=None,
    preview=None,
    *,
    original_query=None,
    inspect_evidence=None,
    anchors=(),
    routes=None,
    origins=(),
):
    auto = request.mode == "auto"
    mode = "recall" if auto else request.mode
    tier = TIERS[mode]
    metrics.update(mode=request.mode, startup_ms=0, batches=0, reused_batches=0)
    start = perf_counter()
    view = index.query_view()
    expr = view.match_query(request.query)
    stored = cache.lexical.get(tier.candidates) if cache else None
    if stored is None:
        hits = view.retrieve(expr, set(), tier.candidates) if expr else []
        if original_query:
            raw = view.match_query(original_query)
            direct = view.retrieve(raw, set(), tier.candidates) if raw else []
            hits = combine_hits(direct, hits, tier.candidates)
        if routes is not None:
            hits = routes.combine(
                view,
                request,
                hits,
                tier.candidates,
                metrics,
                original_query,
                anchors,
                origins,
            )
        if cache is not None:
            cache.lexical[tier.candidates] = tuple(hits)
            if routes is not None:
                cache.route_info[tier.candidates] = (
                    metrics["temporal"],
                    metrics["routes"].copy(),
                )
    else:
        hits = list(stored)
        if routes is not None:
            metrics["temporal"], info = cache.route_info[tier.candidates]
            metrics["routes"] = info.copy()
        metrics["lexical_hit"] = True
    initial = len(hits)
    if mode == "recall" and 0 < initial < tier.limit and routes is None:
        # Unscored seeds have equal weight. Only fill vacant slots, never evict a direct hit.
        seeds = [{**hit, "jev_score": 0.0} for hit in hits]
        terms = view.expansion_terms(request.query, seeds, 20)
        if terms:
            extra, _ = view.retrieve_expansion(
                expr, terms, {h["id"] for h in hits}, tier.limit - initial
            )
            hits.extend({**h, "hop": 1} for h in extra)
            metrics["expanded"] = len(extra)
    metrics.update(
        lexical_ms=round((perf_counter() - start) * 1000), candidates=len(hits)
    )
    if not hits:
        return []

    if preview:
        await preview("lexical", hits)

    adaptive = auto and routes is not None
    terms = (
        {t.casefold() for t in index_tokens(request.query) if len(t) > 1}
        - _QUESTION_WORDS
        if adaptive
        else set()
    )

    async def score(model, workers, rows):
        payload = [
            {k: h[k] for k in ("id", "source_id", "title", "content")} for h in rows
        ]
        if adaptive:
            for row in payload:
                row["content"] = scoring_excerpt(row["content"], terms)
                row["title"] = scoring_excerpt(row["title"], terms, 96)
        chunks = [payload[i : i + 4] for i in range(0, len(payload), 4)]
        # D1 sees the whole ordered batch. IDs identify exact text within this snapshot.
        scores = cache.scores if cache else {}
        keys = [
            (model, workers, adaptive, tuple(h["id"] for h in chunk))
            for chunk in chunks
        ]
        missing = [(key, part) for key, part in zip(keys, chunks) if key not in scores]
        pending = [part for _, part in missing]
        metrics["reused_batches"] += len(chunks) - len(pending)
        if not pending:
            metrics.setdefault(model + "_ms", 0)
            return [s for key in keys for s in scores[key]]
        stage = perf_counter()
        try:
            async with asyncio.timeout(180):
                result, load = await provider.score(
                    model, workers, request.query, pending
                )
            if len(result) != len(pending):
                raise ValueError("batch count")
            for part, chunk in zip(result, pending):
                if len(part) != len(chunk) or any(
                    type(x) not in (int, float) or not 0 <= x <= 1 for x in part
                ):
                    raise ValueError("invalid scores")
        except (OSError, RuntimeError, ValueError, TypeError, KeyError, TimeoutError):
            gaps.append(model.upper() + "_UNAVAILABLE")
            return None
        finally:
            metrics[model + "_ms"] = metrics.get(model + "_ms", 0) + round(
                (perf_counter() - stage) * 1000
            )
        metrics["startup_ms"] += load
        metrics["batches"] += len(pending)
        scores.update((key, part) for (key, _), part in zip(missing, result))
        return [s for key in keys for s in scores[key]]

    if provider is None:
        gaps.append("NO_LOCAL_SCORER")
        return hits
    early = None
    if auto or (preview and len(hits) > 64):
        # Fetch once. Keep the original order and batch boundaries when extending.
        start_budget = 32 if adaptive and request.limit <= 10 else 64
        first = await score("liquid", 8, hits[:start_budget])
        if first is None:
            return hits
        early = rank_parents(hits[:start_budget], first, parents)
        ranked = early
        if auto:
            lexical = list(dict.fromkeys(parents[h["source_id"]] for h in hits[:64]))[
                :3
            ]
            question = original_query or request.query
            resolution = metrics.get("resolution", "none")
            steps = []
            previous = ()
            # Every non-final boundary is a multiple of the four-row scoring batch.
            budgets = (32, 64, 128, 256) if start_budget == 32 else (64, 128, 256)
            for budget in budgets:
                if budget > start_budget:
                    if (
                        not adaptive
                        and budget == 128
                        and steps[-1][1]
                        in {
                            "history_or_uncertain",
                            "conflict",
                        }
                    ):
                        continue
                    if preview:
                        await preview(f"d1_{len(first)}", ranked)
                    previous = [parents[h["source_id"]] for h in ranked[:3]]
                    tail = await score("liquid", 8, hits[len(first) : budget])
                    if tail is None:
                        return hits
                    first = first + tail
                    ranked = rank_parents(hits[:budget], first, parents)
                if gaps or initial < tier.limit:
                    mode, reason = "recall", "conflict" if gaps else "sparse_expansion"
                else:
                    mode, reason = auto_route(
                        question,
                        ranked,
                        lexical,
                        parents,
                        resolution,
                        request.limit,
                        expanded=budget > 64,
                        evidence=inspect_evidence,
                        anchors=anchors,
                        previous=previous,
                    )
                if (
                    adaptive
                    and budget >= 64
                    and previous
                    and reason
                    in {"history_or_uncertain", "weak_coverage", "rank_disagreement"}
                    and resolution not in {"unresolved", "change_hint", "route_hint"}
                    and request.limit <= 10
                ):
                    head = [parents[h["source_id"]] for h in ranked[:3]]
                    if head == previous or (
                        head[0] == previous[0]
                        and len(set(head).intersection(previous)) >= 2
                    ):
                        mode, reason = "balanced", "stable_head"
                if budget == 128 and reason == "rank_disagreement" and previous:
                    head = {parents[h["source_id"]] for h in ranked[:3]}
                    if len(head.intersection(previous)) >= 2:
                        mode, reason = "balanced", "stable_coverage"
                steps.append((budget, reason))
                if mode != "recall" or len(first) == len(hits):
                    break
            hits = hits[: len(first)]
            tier = TIERS[mode]
            metrics.update(
                selected_mode=mode,
                route_reason=reason,
                scored_candidates=len(hits),
                checkpoint=budget,
                checkpoints=steps,
            )
        else:
            await preview("d1_64", early)
            rest = await score("liquid", 8, hits[64:])
            if rest is None:
                return hits
            ranked = rank_parents(hits, first + rest, parents)
    else:
        d1 = await score("liquid", 8, hits)
        if d1 is None:
            return hits
        ranked = rank_parents(hits, d1, parents)
        if mode == "wide" and len(hits) > 64:
            early = rank_parents(hits[:64], d1[:64], parents)
    if hasattr(provider, "packed_layers"):
        metrics["packed_layers"] = provider.packed_layers
    metrics["scorer"] = "liquid"
    if mode == "wide" and early is not None:
        mark_priority(ranked, early, parents, 10)
    if tier.rerank:
        if preview:
            await preview("d1_full", ranked)
        rerank = (
            8
            if adaptive and metrics["checkpoint"] == 32 and mode == "balanced"
            else tier.rerank
        )
        head = ranked[:rerank]
        metrics["rerank_candidates"] = len(head)
        second = await score("nemotron", 4 if tier.rerank == 16 else 8, head)
        if second is not None:
            metrics["scorer"] = "liquid+nemotron"
            ranked = fuse(head, second) + ranked[len(head) :]
            if mode == "recall":
                mark_priority(ranked, hits, parents, 2)
    return ranked


def mark_priority(ranked, seeds, parents, limit):
    # Different blocks can represent the same parent in two rankings.
    positions = {}
    for hit in seeds:
        positions.setdefault(parents[hit["source_id"]], len(positions) + 1)
        if len(positions) == limit:
            break
    for hit in ranked:
        pos = positions.get(parents[hit["source_id"]])
        if pos:
            hit["_priority"] = pos


def rank_parents(hits, d1, parents):
    unique = {}
    for hit, value in sorted(zip(hits, d1), key=lambda pair: -pair[1]):
        key = parents[hit["source_id"]]
        unique.setdefault(
            key,
            {
                **hit,
                "jev_score": value,
                "hop": hit.get("hop", 0),
                "liquid_rank": len(unique) + 1,
            },
        )
    return list(unique.values())
