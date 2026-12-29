"""Read-only retrieval. The worker cannot select an index or endpoint from tool input."""

import asyncio
import os
import re
import time
from contextlib import nullcontext
from copy import deepcopy
from pathlib import Path
from typing import Annotated, Literal

import aiohttp
from pydantic import Field, ValidationError
from zleap.sag2 import JevClient, JevConfig, SQLiteIndex

from collection import Collection
from compact import select as select_excerpts
from evidence import cover, followups, prioritize, window
from reference import resolve
from relations import infer_subject, relative_day
from routes import Channels, after_cutoff, cutoff, cutoff_minute, preserve
from snapshot import (
    FORMAT,
    INDEX_ERRORS,
    Id,
    MemoryErrorCode,
    Model,
    lifecycle,
    load_snapshot,
    lock,
    sections,
)
from tiers import MODES, TIERS, TierSession, parent_map, run_tier


class Scope(Model):
    project: Id
    task: Id


ReadRef = Annotated[str, Field(min_length=1, max_length=240)]


class Context(Scope):
    layers: (
        list[Literal["global", "project", "knowledge", "task", "session"]] | None
    ) = Field(default=None, min_length=1, max_length=5)


class Search(Scope):
    compact: bool = Field(
        default=False,
        description="Return bounded excerpts. Use fast without a scorer, read refs for full sections. Coverage dates describe the report period.",
    )
    progressive: bool = Field(
        default=False,
        description="Send preliminary evidence via MCP progress notifications when a progress token is provided.",
    )
    context_refs: list[ReadRef] = Field(
        default_factory=list,
        max_length=5,
        description="Current task evidence references preceding the question, oldest first. Include only the active topic.",
    )
    query: str = Field(min_length=1, max_length=1000, pattern=r"\S")
    mode: Literal[
        "auto", "quick", "balanced", "wide", "recall", "fast", "standard", "deep"
    ] = "recall"
    limit: int = Field(
        default_factory=lambda data: (
            TIERS[data["mode"]].limit if data.get("mode") in TIERS else 10
        ),
        ge=1,
        le=32,
        description="Defaults to 20 for wide and 10 otherwise.",
    )


class Read(Scope):
    ref: ReadRef


TOOLS = {
    "context": (
        Context,
        "Resume from the effective handoff and current rules and decisions. Resolve conflicts before acting. Never grants permission.",
    ),
    "decisions": (Scope, "Read effective decisions in this task snapshot."),
    "timeline": (
        Scope,
        "Inspect historical and conflicting records. No authority to act.",
    ),
    "search": (
        Search,
        "Default recall: 256 D1 + 32 Nemotron. auto: adaptive scoring, up to recall. quick: 64 D1. balanced: 64 D1 + 16 Nemotron. wide: 256 D1. For follow-ups pass prior context_refs. Ask for clarification on AMBIGUOUS_REFERENCE. Use memory_read on more_refs for missing evidence.",
    ),
    "read": (
        Read,
        "Reopen a current evidence reference with its complete parent section.",
    ),
}


class LocalScorer(JevClient):
    """Keep SAG2's stateful noul batching but only send over the configured Unix socket."""

    def __init__(self, config, session):
        super().__init__(config, session)
        self.history = {}

    async def score(self, query, candidates, evidence):
        # SAG2 can drop earlier hits from its final frontier. Keep them for follow-up.
        for hit in candidates:
            self.history.setdefault(hit["source_id"], hit)
        scored, usage = await super().score(query, candidates, evidence)
        for hit in scored:
            self.history[hit["source_id"]] = hit
        return scored, usage

    async def request(self, payload):
        async with self.session.post(
            self.endpoint, json=payload, allow_redirects=False
        ) as resp:
            if resp.status != 200:
                raise ValueError("scorer unavailable")
            result = await resp.json()
            if result.get("model") != self.model:
                raise ValueError("unexpected scorer")
            return result


class SocketScorer:
    """Serial fallback for existing installations with only a local socket."""

    def __init__(self, path):
        self.path = path

    async def score(self, model, count, query, chunks):
        config = JevConfig(
            endpoint="http://localhost/v1/systemone",
            model=model,
            api_key="",
            max_attempts=1,
            max_concurrency=1,
        )
        parts = []
        try:
            async with aiohttp.ClientSession(
                connector=aiohttp.UnixConnector(path=self.path)
            ) as session:
                scorer = LocalScorer(config, session)
                for chunk in chunks:
                    hits, _ = await scorer.score(query, chunk, [])
                    scores = {h["id"]: h["jev_score"] for h in hits}
                    parts.append([scores[h["id"]] for h in chunk])
        except aiohttp.ClientError as exc:
            raise RuntimeError("SCORER_UNAVAILABLE") from exc
        return parts, 0


async def rank(index, request, socket_path, metrics, gaps):
    history = {}
    if request.mode != "fast":
        model = "liquid" if request.mode == "standard" else "nemotron"
        if socket_path:
            try:
                config = JevConfig(
                    endpoint="http://localhost/v1/systemone",
                    model=model,
                    api_key="",
                    max_attempts=1,
                    max_concurrency=1,
                )
                async with asyncio.timeout(20 if model == "liquid" else 120):
                    async with aiohttp.ClientSession(
                        connector=aiohttp.UnixConnector(path=socket_path)
                    ) as session:
                        scorer = LocalScorer(config, session)
                        history = scorer.history
                        result = await index.search(
                            request.query,
                            scorer=scorer,
                            candidate_k=16 if model == "liquid" else 64,
                            seed_k=10,
                            max_hops=0 if model == "liquid" else 2,
                            expansion_term_limit=20,
                        )
                if result["jev_usage"]["requests"]:
                    metrics.update(
                        scorer=model,
                        batches=result["jev_usage"]["requests"],
                        hops=max(c["hop"] for c in history.values()),
                    )
                return merge_hits(result["candidates"], history)
            except (
                TimeoutError,
                aiohttp.ClientError,
                OSError,
                ValueError,
                TypeError,
                KeyError,
            ):
                gaps.append("SCORER_UNAVAILABLE")
        else:
            gaps.append("NO_LOCAL_SCORER")
    view = index.query_view()
    expr = view.match_query(request.query)
    hits = view.retrieve(expr, set(), 64) if expr else []
    return merge_hits(hits, history)


def merge_hits(ranked, history):
    merged = {hit["source_id"]: hit for hit in ranked}
    for key, hit in sorted(
        history.items(), key=lambda pair: -pair[1].get("jev_score", 0)
    ):
        merged.setdefault(key, hit)
    return list(merged.values())


def evidence(doc, block, path, body, digest):
    return {
        "ref": f"{digest}:{doc.id}:{block.id}",
        "source": doc.source,
        "document": doc.id,
        "revision": doc.revision,
        **({"origin": doc.origin} if doc.origin else {}),
        **({"layer": doc.layer} if doc.layer else {}),
        "title": doc.title,
        "kind": doc.kind,
        "at": doc.at.isoformat(),
        "heading": [h.text for h in path],
        "block": block.id,
        "text": "\n".join(b.text for b in body),
        "blocks": [b.id for b in body],
    }


async def retrieve(
    index,
    snap,
    action,
    req,
    socket_path,
    metrics,
    gaps,
    pools,
    session,
    cache,
    emit,
    today=None,
):
    digest = index.corpus_digest
    versions = index.metadata.get("versions", {})

    def resolve_ref(ref):
        version, _, source = ref.partition(":")
        if version != versions.get(source.partition(":")[0], digest):
            raise MemoryErrorCode("STALE_REFERENCE")
        return source

    hidden = lifecycle(snap)
    conflicts = [
        d.id
        for d in snap.documents
        if hidden.get(d.id) == "conflict"
        and (action != "decisions" or d.kind == "decision")
    ]
    if conflicts and action in ("context", "search", "decisions"):
        gaps.append("CONFLICT")
        metrics["conflicts"] = conflicts
    if action == "search" and index.metadata["format"] != FORMAT and conflicts:
        raise MemoryErrorCode("REINDEX_REQUIRED")
    docs = sorted(snap.documents, key=lambda d: d.at, reverse=True)
    lookup = {d.id: d for d in docs if d.id not in hidden}
    if action in ("context", "timeline", "decisions"):
        kinds = {
            "context": {"rule", "decision", "handoff"},
            "decisions": {"decision"},
            "timeline": {"event", "handoff", "decision"},
        }[action]
        items = []
        known = {d.id for d in docs}
        for d in docs:
            history = action == "timeline"
            if action == "context" and req.layers is not None:
                if d.memory_layer not in req.layers:
                    continue
            elif d.kind not in kinds and not (history and d.id in hidden):
                continue
            if not history and d.id in hidden:
                continue
            item = evidence(d, d.blocks[0], [], d.blocks, digest)
            item["ref"] = f"{digest}:{d.id}:@document"
            if d.id in hidden:
                item.pop("ref")
                item["state"] = hidden[d.id]
            else:
                item["state"] = "recorded"
            if history and d.topic:
                item["topic"] = d.topic
            if history and d.predecessors:
                item["supersedes"] = [i for i in d.predecessors if i in known]
            items.append(item)
        return items

    if action == "read":
        key = resolve_ref(req.ref)
        hits = [{"source_id": key}]
    else:
        context = []
        until = cutoff(req.query) if isinstance(index, Collection) else None
        minute = cutoff_minute(req.query) if until else None
        remaining = 24000
        for ref in req.context_refs:
            source = resolve_ref(ref)
            item = restore([{"source_id": source}], lookup, digest, ref)[0]
            if after_cutoff(lookup[item["document"]], until, minute):
                raise MemoryErrorCode("FUTURE_REFERENCE")
            remaining -= (
                len(item["title"]) + len(item["text"]) + sum(map(len, item["heading"]))
            )
            if remaining < 0:
                raise MemoryErrorCode("CONTEXT_TOO_LARGE")
            context.append("\n".join([item["title"], *item["heading"], item["text"]]))
        if not context and not conflicts and not today:
            for doc in lookup.values():
                if doc.kind == "handoff" and not after_cutoff(doc, until, minute):
                    context.extend(
                        b.text
                        for b in doc.blocks
                        if b.id in {"focus", "goal"} and not b.level
                    )
        original = req.query
        origins = []
        state, anchors = resolve(original, context)
        if today and state in {"none", "unresolved"}:
            state, anchors, origins = infer_subject(
                original,
                (d for d in lookup.values() if not after_cutoff(d, until, minute)),
                until,
                today,
                context,
            )
        metrics.update(resolution=state, anchor_count=len(anchors))
        if today and state == "unresolved":
            gaps.append("UNRESOLVED_REFERENCE")
            return []
        if state == "ambiguous":
            gaps.append("AMBIGUOUS_REFERENCE")
            return []
        # Only expand explicitly registered aliases in this snapshot. Never chain expansions.
        terms = list(
            dict.fromkeys(
                full
                for alias, full in snap.aliases.items()
                if alias.casefold() in req.query.casefold() and full not in req.query
            )
        )
        if terms:
            req = req.model_copy(
                update={"query": req.query + " " + " ".join(terms[:8])}
            )
            metrics["aliases"] = min(len(terms), 8)
        raw_query = req.query
        if anchors:
            req = req.model_copy(
                update={"query": raw_query + " (" + " ".join(anchors) + ")"}
            )
        combined = isinstance(index, Collection)
        if req.mode in MODES or combined:
            provider = pools or (SocketScorer(socket_path) if socket_path else None)
            if session is not None:
                view, parents = session.prepare(index, snap, lookup.values(), metrics)
            else:
                view, parents = index, parent_map(lookup.values())

            routes = None
            if combined:
                if not hasattr(view, "channels"):
                    view.channels = Channels(view, parents, lookup, index.owners)
                routes = view.channels
                if req.mode == "fast":
                    lexical = view.query_view()
                    expr = lexical.match_query(req.query)
                    records = ()
                    if req.compact and routes.records and expr:
                        direct, records = await asyncio.gather(
                            asyncio.to_thread(lexical.retrieve, expr, set(), 64),
                            asyncio.to_thread(routes.record_hits, req.query),
                        )
                    else:
                        direct = lexical.retrieve(expr, set(), 64) if expr else []
                    combined_hits = routes.combine(
                        lexical,
                        req,
                        direct,
                        64,
                        metrics,
                        original,
                        anchors,
                        origins,
                        records=records,
                    )
                    result = restore(combined_hits, lookup, digest)
                    preserve(result, combined_hits, metrics)
                    return result

            async def preview(stage, rows):
                items = restore(rows, lookup, digest, limit=min(req.limit, 3))
                if items:
                    await emit(
                        {
                            "stage": stage,
                            "provisional": True,
                            "generation": snap.generation,
                            "items": items,
                        }
                    )

            def assemble(rows, selected, info):
                items = restore(rows, lookup, digest)
                room = prioritize(items, rows, selected)

                def expand(source):
                    return restore([{"source_id": source}], lookup, digest)[0]

                def extra(clause):
                    index_view = view.query_view()
                    expr = index_view.match_query(clause)
                    rows = index_view.retrieve(expr, set(), 8) if expr else []
                    return restore(rows, lookup, digest)

                if until:
                    preserve(items, rows, info)
                    return items
                info["related"] = followups(original, items, lookup, expand)
                info["coverage"] = cover(
                    original, items, selected, extra, 0 if anchors else room
                )
                if combined:
                    preserve(items, rows, info)
                return items

            checked = None

            def inspect_evidence(rows):
                nonlocal checked
                info = {}
                items = assemble(rows, "quick", info)
                checked = (items, info)
                return items[: window(items, min(10, req.limit))]

            hits = await run_tier(
                view,
                req,
                parents,
                provider,
                metrics,
                gaps,
                cache,
                preview if emit else None,
                original_query=raw_query if anchors else None,
                inspect_evidence=inspect_evidence,
                anchors=anchors,
                routes=routes,
                origins=origins,
            )
            if combined and hits and gaps:
                result = restore(hits, lookup, digest)
                preserve(result, hits, metrics)
                return result
            if hits and not gaps:
                if metrics.get("selected_mode") == "quick" and checked is not None:
                    items, info = checked
                    metrics.update(info)
                    return items
                return assemble(hits, metrics.get("selected_mode", req.mode), metrics)
        else:
            hits = await rank(index, req, socket_path, metrics, gaps)

    return restore(hits, lookup, digest, req.ref if action == "read" else None)


def restore(hits, lookup, digest, ref=None, limit=None):
    items, emitted = [], set()
    for hit in hits:
        source, _, block_id = hit["source_id"].partition(":")
        doc = lookup.get(source)
        if not doc:
            continue
        if ref and block_id == "@document":
            item = evidence(doc, doc.blocks[0], [], doc.blocks, digest)
            item["ref"] = ref
            return [item]
        for block, path, body in sections(doc):
            if block.id != block_id or (source, body[0].id) in emitted:
                continue
            emitted.add((source, body[0].id))
            item = evidence(doc, block, path, body, digest)
            if "jev_score" in hit:
                item.update(score=hit["jev_score"], hop=hit["hop"])
                for field in ("liquid_rank", "nemotron_rank", "rrf"):
                    if field in hit:
                        item[field] = hit[field]
            items.append(item)
            if len(items) == limit:
                return items
            break
    if ref and not items:
        raise MemoryErrorCode("STALE_REFERENCE")
    return items


def resume(snap, items, conflicts):
    """Use named source blocks verbatim. A continuation is never a permission grant."""
    if conflicts:
        return {"state": "needs_confirmation", "conflicts": conflicts}
    item = next((i for i in items if i["kind"] == "handoff"), None)
    if item is None:
        return {"state": "no_handoff"}
    doc = next(d for d in snap.documents if d.id == item["document"])
    fields = {
        b.id: b.text
        for b in doc.blocks
        if not b.level
        and b.id in {"goal", "progress", "blockers", "next", "constraints", "focus"}
    }
    return {
        "state": "available",
        "ref": item["ref"],
        "fields": fields,
        "decisions": [i["ref"] for i in items if i["kind"] == "decision"],
    }


def verify_current(db, stamp):
    if isinstance(db, Collection):
        return db.verify()
    with lock(db):
        current = db.stat()
        if db.is_symlink() or not os.path.samestat(stamp, current):
            raise MemoryErrorCode("SNAPSHOT_CHANGED")
        if db.parent.stat().st_mode & 0o077 or current.st_mode & 0o077:
            raise MemoryErrorCode("PRIVATE_DIRECTORY_REQUIRED")


async def query(
    db: Path,
    action: str,
    args: dict,
    socket_path=None,
    *,
    pools=None,
    session=None,
    progress=None,
):
    started = time.monotonic()
    metrics, gaps = {"scorer": "none"}, []
    try:
        if action not in TOOLS:
            raise MemoryErrorCode("INVALID_ARGUMENT")
        req = TOOLS[action][0].model_validate(args)
        if action == "search":
            metrics["mode"] = req.mode
        combined = isinstance(db, Collection)
        if combined:
            if action not in ("search", "read") or (
                action == "search" and req.mode not in MODES and req.mode != "fast"
            ):
                raise MemoryErrorCode("INVALID_ARGUMENT")
            db.verify()
            stamp = None
            index = db
            session = session or TierSession()
            metrics["shards"] = db.count
        else:
            if not db.is_file() or db.is_symlink():
                raise MemoryErrorCode("NO_SNAPSHOT")
            if db.parent.stat().st_mode & 0o077 or db.stat().st_mode & 0o077:
                raise MemoryErrorCode("PRIVATE_DIRECTORY_REQUIRED")
            with lock(db):
                stamp = db.stat()
                index = SQLiteIndex.open(db)
        with nullcontext() if combined else index:
            snap = db if combined else load_snapshot(index)
            if (req.project, req.task) != (snap.project, snap.task):
                raise MemoryErrorCode("DENIED")

            def bind_refs(items):
                versions = index.metadata.get("versions", {})
                for item in items:
                    if combined:
                        item["index_task"] = db.owners[item["document"]]
                    if "ref" in item and item["document"] in versions:
                        item["ref"] = (
                            versions[item["document"]]
                            + ":"
                            + item["ref"].partition(":")[2]
                        )

            async def emit(event):
                bind_refs(event["items"])
                verify_current(db, stamp)
                await progress(event)
                verify_current(db, stamp)

            cache = None
            today = relative_day(req.query) if combined and action == "search" else None
            stream = None
            if session is not None:
                session.bind(index.corpus_digest, snap, pools)
            if action == "search" and (req.mode in MODES or req.mode == "fast"):
                if req.mode == "fast" and req.compact:
                    # Normalize only leading request boilerplate, not names, dates or negation.
                    core = re.sub(
                        r"^(?:麻烦|请)?(?:帮我)?(?:查一下|搜一下|查询一下|检索一下)[：:\s]*",
                        "",
                        req.query.strip(),
                    )
                    if core and core != req.query and len(core) >= 4:
                        req = req.model_copy(update={"query": core})
                if req.progressive and progress and not req.compact:
                    stream = emit
                if session is not None and (pools is not None or req.mode == "fast"):
                    cache = session.question(
                        (
                            req.query.strip() if req.mode == "fast" else req.query,
                            tuple(req.context_refs),
                            today,
                        )
                    )
                    key = (req.mode, req.limit, req.compact)
                    if key in cache.results:
                        cached = deepcopy(cache.results[key])
                        cache.results.move_to_end(key)
                        verify_current(db, stamp)
                        prior = cached["metrics"]
                        cached["metrics"] = {
                            "mode": req.mode,
                            "scorer": prior["scorer"],
                            "resolution": prior["resolution"],
                            "anchor_count": prior["anchor_count"],
                            "sections": prior["sections"],
                            "cache_hit": True,
                            "batches": 0,
                            "reused_batches": 0,
                            "startup_ms": 0,
                            "elapsed_ms": round(1000 * (time.monotonic() - started)),
                        }
                        if req.compact:
                            for name in ("budget_chars", "excerpt_chars"):
                                cached["metrics"][name] = prior[name]
                        if req.mode == "auto":
                            cached["metrics"].update(
                                selected_mode=prior["selected_mode"],
                                route_reason=prior["route_reason"],
                                checkpoint=prior["checkpoint"],
                                scored_candidates=0,
                            )
                        if combined:
                            cached["metrics"].update(
                                shards=index.count,
                                temporal=prior.get("temporal", "current"),
                            )
                        return cached
                    metrics["cache_hit"] = False
            items = await retrieve(
                index,
                snap,
                action,
                req,
                socket_path,
                metrics,
                gaps,
                pools,
                session,
                cache,
                stream,
                today,
            )
            bind_refs(items)
            more_refs = []
            if action == "search":
                metrics["sections"] = len(items)
                if req.compact:
                    candidates = items
                    docs = {doc.id: doc for doc in snap.documents}
                    items, sizes = select_excerpts(
                        req.query,
                        candidates,
                        docs,
                        req.limit,
                        context_refs=req.context_refs,
                    )
                    metrics.update(sizes)
                    used = {row["ref"] for row in items}
                    more_refs = [
                        row["ref"] for row in candidates if row["ref"] not in used
                    ][:3]
                else:
                    end = window(items, req.limit)
                    more_refs = [row["ref"] for row in items[end:]]
                    items = items[:end]
            elif (
                sum(
                    len(i["text"]) + len(i["title"]) + sum(map(len, i["heading"]))
                    for i in items
                )
                > 24000
            ):
                raise MemoryErrorCode("CONTEXT_TOO_LARGE")
        verify_current(db, stamp)
        metrics["elapsed_ms"] = round(1000 * (time.monotonic() - started))
        result = {
            "status": "partial" if gaps else "ok" if items else "empty",
            "generation": snap.generation,
            "items": items,
            "more_refs": more_refs,
            "gaps": gaps,
            "metrics": metrics,
        }
        if action == "context":
            refs = {d.id: d.memory_layer for d in snap.documents}
            layers = {}
            for item in items:
                layers.setdefault(refs[item["document"]], []).append(item["ref"])
            result["layers"] = layers
            result["resume"] = resume(snap, items, metrics.get("conflicts", []))
        if cache is not None and result["status"] == "ok":
            cache.remember(key, deepcopy(result))
        return result
    except MemoryErrorCode as exc:
        code = str(exc)
    except ValidationError:
        code = "INVALID_ARGUMENT"
    except INDEX_ERRORS:
        # Never propagate database paths, input snippets or service exception bodies.
        code = "INDEX_UNAVAILABLE"
    return {"status": "error", "error": code, "items": []}
