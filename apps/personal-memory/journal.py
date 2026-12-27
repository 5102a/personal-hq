"""Local operator review and opt-in, content-free retrieval telemetry."""

import hashlib
import json
import math
import os
import re
import secrets
import sqlite3
import stat
from collections import Counter
from contextlib import closing, contextmanager
from datetime import UTC, datetime
from typing import Literal

from pydantic import Field

from memory import ReadRef, Scope
from snapshot import (
    Delta,
    Document,
    Id,
    MemoryErrorCode,
    SQLiteIndex,
    Text,
    lifecycle,
    load_snapshot,
    lock,
    marker,
    patch,
    sections,
)


class Handoff(Scope):
    origin: Id
    goal: Text
    progress: Text
    blockers: Text | None = None
    constraints: Text
    next: Text


class Proposal(Scope):
    origin: Id
    category: Literal["experience", "decision", "preference"]
    text: Text
    topic: Id


class Capture(Scope):
    origin: Id
    notes: str = Field(min_length=1, max_length=12000)


def extract(req):
    # Only explicit, attributed sentences can enter the review queue.
    kinds = {
        "已验证经验": "experience",
        "已确认决策": "decision",
        "本人偏好": "preference",
    }
    for line in req.notes.splitlines():
        found = re.fullmatch(
            r"(已验证经验|已确认决策|本人偏好)\[([a-zA-Z0-9._-]+)\][：:]\s*(.+)",
            line.strip(),
        )
        if found:
            tag, topic, text = found.groups()
            yield Proposal(
                project=req.project,
                task=req.task,
                origin=req.origin,
                category=kinds[tag],
                topic=topic,
                text=text,
            )


class Feedback(Scope):
    trace: Id
    expected_refs: list[ReadRef] = Field(default_factory=list, max_length=32)
    retrieval: Literal["useful", "wrong", "missing"]
    answer: Literal["correct", "incorrect", "unknown"] = "unknown"


class Review(Scope):
    candidate: Id
    decision: Literal["approve", "reject"]
    generation: int = Field(gt=0)
    replaces: list[Id] = Field(default_factory=list, max_length=500)


CONTRIBUTIONS = {
    "handoff": (
        Handoff,
        "Queue a structured handoff for operator review. Does not change the active task.",
    ),
    "capture": (
        Capture,
        "Extract explicitly marked facts from authorized task notes into review only.",
    ),
    "propose": (
        Proposal,
        "Suggest an experience, preference or decision for review. Never grants permission.",
    ),
    "feedback": (
        Feedback,
        "Rate a search trace from this credential. No raw question or answer required.",
    ),
}
MANAGEMENT = {"pending": Scope, "review": Review, "quality": Scope}


@contextmanager
def ledger(db):
    path = db.with_name("review.sqlite")
    if path.is_symlink() or db.is_symlink() or db.parent.stat().st_mode & 0o077:
        raise MemoryErrorCode("PRIVATE_DIRECTORY_REQUIRED")
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "rb") as f:
        st = os.fstat(f.fileno())
        if (
            not stat.S_ISREG(st.st_mode)
            or st.st_uid != os.getuid()
            or st.st_mode & 0o077
        ):
            raise MemoryErrorCode("PRIVATE_DIRECTORY_REQUIRED")
        with closing(sqlite3.connect(path, timeout=3)) as conn, conn:
            conn.execute("PRAGMA secure_delete=ON")
            conn.execute("BEGIN IMMEDIATE")
            conn.execute("""CREATE TABLE IF NOT EXISTS suggestions(
                id TEXT PRIMARY KEY,state TEXT NOT NULL, payload TEXT, author TEXT NOT NULL)""")
            conn.execute("""CREATE TABLE IF NOT EXISTS traces(
                id TEXT PRIMARY KEY,actor TEXT,generation INTEGER,mode TEXT,status TEXT,
                elapsed INTEGER,hit INTEGER,parents TEXT NOT NULL,retrieval TEXT,answer TEXT,ranks TEXT)""")
            yield conn


def trace_search(db, actor, result, elapsed):
    metrics = result.get("metrics", {})
    trace = secrets.token_hex(16)
    with ledger(db) as conn:
        conn.execute(
            "INSERT INTO traces VALUES(?,?,?,?,?,?,?,?,NULL,NULL,NULL)",
            (
                trace,
                actor,
                result["generation"],
                metrics.get("selected_mode", metrics.get("mode")),
                result["status"],
                elapsed,
                bool(metrics.get("cache_hit")),
                json.dumps(
                    [
                        marker(row["document"] + ":" + row["blocks"][0])
                        for row in result["items"]
                    ]
                ),
            ),
        )
        conn.execute(
            "DELETE FROM traces WHERE rowid <= (SELECT max(rowid)-10000 FROM traces)"
        )
    return dict(result, trace=trace)


def quality(conn):
    rows = conn.execute(
        "SELECT generation,mode,status,elapsed,hit,retrieval,answer,ranks FROM traces"
    ).fetchall()
    times = sorted(r[3] for r in rows)
    labels = [json.loads(r[7]) for r in rows if r[7]]
    return dict(
        status="ok",
        labelled=len(labels),
        complete={k: sum(max(rr) <= k for rr in labels) for k in [3, 10]},
        searches=len(rows),
        cache_hits=sum(r[4] for r in rows),
        mean_ms=round(sum(times) / len(times), 2) if times else None,
        p95_ms=times[math.ceil(len(times) * 0.95) - 1] if times else None,
        **{
            name: dict(Counter(r[i] for r in rows if r[i] is not None))
            for i, name in [
                (0, "generations"),
                (1, "modes"),
                (2, "statuses"),
                (5, "retrieval"),
                (6, "answers"),
            ]
        },
    )


def draft(req):
    if isinstance(req, Handoff):
        fields = req.model_dump(
            exclude_none=True, exclude={"project", "task", "origin"}
        )
        return {
            "kind": "handoff",
            "title": "任务交接",
            "layer": "task",
            "blocks": [{"id": k, "text": v} for k, v in fields.items()],
        }
    kind, layer = {
        "experience": ("knowledge", "project"),
        "preference": ("rule", "project"),
        "decision": ("decision", "project"),
    }[req.category]
    return {
        "kind": kind,
        "layer": layer,
        "topic": None if kind == "knowledge" else req.topic,
        "title": req.topic,
        "blocks": [{"id": "body", "text": req.text}],
    }


def enqueue(conn, req, actor):
    doc = draft(req)
    if any(not x["text"].strip() for x in doc["blocks"]):
        raise MemoryErrorCode("EMPTY_SOURCE")
    if re.search(
        r"(?i)(bearer\s+|(?:cookie|token|secret|password|api[-_]?key|密码|密钥|验证码)\s*[:=：])",
        req.model_dump_json(),
    ):
        raise MemoryErrorCode("SENSITIVE_INPUT")
    normalized = json.dumps(
        [req.project, req.task, doc], ensure_ascii=False, sort_keys=True
    )
    key = hashlib.sha256(normalized.encode()).hexdigest()
    payload = json.dumps({"origin": req.origin, "document": doc}, ensure_ascii=False)
    cursor = conn.execute(
        "INSERT OR IGNORE INTO suggestions VALUES(?,'pending',?,?)",
        (key, payload, actor),
    )
    state = conn.execute("SELECT state FROM suggestions WHERE id=?", (key,)).fetchone()[
        0
    ]
    return {
        "status": "ok",
        "candidate": key,
        "state": state,
        "duplicate": not cursor.rowcount,
    }


def review(conn, db, snap, req):
    row = conn.execute(
        "SELECT state,payload FROM suggestions WHERE id=?", (req.candidate,)
    ).fetchone()
    if not row:
        raise MemoryErrorCode("UNKNOWN_CANDIDATE")
    state, raw = row
    if state != "pending":
        return {"status": "ok", "state": state}
    if req.generation != snap.generation:
        raise MemoryErrorCode("STALE_GENERATION")
    identifier = "review-" + req.candidate
    state = "approved" if req.decision == "approve" else "rejected"
    if any(x.id == identifier for x in snap.documents):
        # A previous atomic publish may have succeeded before the review receipt committed.
        state = "approved"
    elif state == "approved":
        obj = json.loads(raw)
        doc = Document(
            id=identifier,
            source="agent",
            revision=1,
            at=datetime.now(UTC),
            origin=obj["origin"],
            supersedes=(
                req.replaces[0] if len(req.replaces) == 1 else req.replaces or None
            ),
            **obj["document"],
        )
        hidden = lifecycle(snap)
        current = {
            d.id
            for d in snap.documents
            if doc.slot and d.slot == doc.slot and hidden.get(d.id) != "superseded"
        }
        if set(req.replaces) != current or len(req.replaces) != len(current):
            raise MemoryErrorCode("CONFIRM_REPLACEMENTS")
        patch(
            db,
            Delta(
                project=req.project,
                task=req.task,
                base_generation=req.generation,
                upsert=[doc],
            ),
        )
    conn.execute(
        "UPDATE suggestions SET state=?,payload=NULL WHERE id=?", (state, req.candidate)
    )
    return {
        "status": "ok",
        "state": state,
        "document": identifier if state == "approved" else None,
    }


def operate(db, action, req, actor="operator"):
    if (
        db.is_symlink()
        or db.parent.is_symlink()
        or db.parent.stat().st_mode & 0o077
        or db.stat().st_mode & 0o077
    ):
        raise MemoryErrorCode("PRIVATE_DIRECTORY_REQUIRED")
    with ledger(db) as conn:
        with lock(db), SQLiteIndex.open(db) as index:
            snap = load_snapshot(index)
            versions = index.metadata.get("versions", {})
            digest = index.corpus_digest
        if (snap.project, snap.task) != (req.project, req.task):
            raise MemoryErrorCode("DENIED")
        if action == "quality":
            return quality(conn)
        if action == "feedback":
            seen = conn.execute(
                "SELECT retrieval,answer,parents,ranks FROM traces WHERE id=? AND actor=? AND generation=?",
                (req.trace, actor, snap.generation),
            ).fetchone()
            if not seen:
                raise MemoryErrorCode("UNKNOWN_TRACE")
            ranks = None
            if req.expected_refs:
                hidden = lifecycle(snap)
                expected = set(req.expected_refs)
                matched = set()
                for d in snap.documents:
                    if d.id in hidden:
                        continue
                    for b, _, body in sections(d):
                        ref = f"{versions.get(d.id, digest)}:{d.id}:{b.id}"
                        if ref in expected:
                            expected.remove(ref)
                            matched.add(marker(d.id + ":" + body[0].id))
                if expected:
                    raise MemoryErrorCode("STALE_REFERENCE")
                order = json.loads(seen[2])
                ranks = json.dumps(
                    sorted(order.index(k) + 1 if k in order else 33 for k in matched)
                )
            if seen[0] and (seen[0], seen[1], seen[3]) != (
                req.retrieval,
                req.answer,
                ranks,
            ):
                raise MemoryErrorCode("ALREADY_RATED")
            conn.execute(
                "UPDATE traces SET retrieval=?,answer=?,ranks=? WHERE id=?",
                (req.retrieval, req.answer, ranks, req.trace),
            )
            return {"status": "ok", "duplicate": bool(seen[0])}
        if action == "pending":
            return {
                "status": "ok",
                "generation": snap.generation,
                "items": [
                    dict(candidate=key, **json.loads(payload))
                    for key, payload in conn.execute(
                        "SELECT id,payload FROM suggestions WHERE state='pending' ORDER BY rowid"
                    )
                ],
            }
        if action == "review":
            return review(conn, db, snap, req)
        if action == "capture":
            return {
                "status": "ok",
                "items": [enqueue(conn, item, actor) for item in extract(req)],
            }
        result = enqueue(conn, req, actor)
        if action == "handoff" and not result["duplicate"]:
            notes = Capture(
                project=req.project,
                task=req.task,
                origin=req.origin,
                notes=req.progress,
            )
            result["extracted"] = [
                enqueue(conn, item, actor) for item in extract(notes)
            ]
        return result
