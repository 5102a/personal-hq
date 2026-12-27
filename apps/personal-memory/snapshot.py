"""One immutable SQLite index per trusted project/task. Only the importer writes."""

import fcntl
import hashlib
import json
import os
import sqlite3
import tempfile
from collections import defaultdict
from contextlib import contextmanager
from pathlib import Path
from typing import Annotated, Literal

from pydantic import (
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    PrivateAttr,
    StringConstraints,
)
from sqlalchemy.exc import SQLAlchemyError
from zleap.sag2 import LancePassage, SQLiteIndex

INDEX_ERRORS = (
    sqlite3.Error,
    SQLAlchemyError,
    OSError,
    KeyError,
    TypeError,
    ValueError,
)
Id = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$")]
Text = Annotated[str, StringConstraints(min_length=1, max_length=1600, pattern=r"\S")]
Alias = Annotated[str, StringConstraints(min_length=2, max_length=64, pattern=r"\S")]


class MemoryErrorCode(Exception):
    """Only stable, non-sensitive error codes cross the tool boundary."""


class Model(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Block(Model):
    id: Id
    text: Text
    # 0 is a body block. Heading blocks retain the source hierarchy.
    level: int = Field(default=0, ge=0, le=9)


class Document(Model):
    id: Id
    revision: int = Field(gt=0)
    source: Literal["docx", "base", "handoff", "agent"]
    title: Text
    at: AwareDatetime
    kind: Literal["knowledge", "rule", "decision", "event", "handoff"]
    blocks: list[Block] = Field(min_length=1, max_length=256)
    supersedes: Id | Annotated[list[Id], Field(min_length=2, max_length=500)] | None = (
        None
    )
    topic: Id | None = None
    origin: Id | None = Field(default=None, exclude_if=lambda v: v is None)
    layer: Literal["global", "project", "knowledge", "task", "session"] | None = Field(
        default=None, exclude_if=lambda v: v is None
    )

    @property
    def memory_layer(self):
        return (
            self.layer
            or {
                "rule": "project",
                "knowledge": "knowledge",
                "decision": "project",
                "event": "session" if self.source == "agent" else "task",
                "handoff": "task",
            }[self.kind]
        )

    @property
    def predecessors(self):
        if isinstance(self.supersedes, str):
            return [self.supersedes]
        return self.supersedes or []

    @property
    def slot(self):
        if self.kind == "handoff":
            return ("handoff", None)
        return (self.kind, self.topic) if self.topic else None


class Delta(Model):
    project: Id
    task: Id
    base_generation: int = Field(gt=0)
    upsert: list[Document] = Field(default_factory=list, max_length=500)
    remove: list[Id] = Field(default_factory=list, max_length=500)


class Snapshot(Model):
    _archived: set[str] = PrivateAttr(default_factory=set)
    _forgotten: set[str] = PrivateAttr(default_factory=set)
    project: Id
    task: Id
    generation: int = Field(gt=0)
    aliases: dict[Alias, Alias] = Field(default_factory=dict, max_length=64)
    documents: list[Document] = Field(max_length=500)


def sections(doc):
    """Yield one passage per body block with a shared, bounded parent section."""
    headings, body = [], []

    def emit():
        if sum(len(b.text) for b in headings + body) > 4000:
            raise MemoryErrorCode("SECTION_TOO_LARGE")
        for block in body:
            yield block, headings[:], body[:]

    seen = set()
    for block in doc.blocks:
        if block.id in seen:
            raise MemoryErrorCode("DUPLICATE_BLOCK")
        seen.add(block.id)
        if block.level:
            yield from emit()
            if headings and not body and block.level <= headings[-1].level:
                raise MemoryErrorCode("EMPTY_SECTION")
            headings = [h for h in headings if h.level < block.level] + [block]
            body = []
        else:
            body.append(block)
    if not body:
        raise MemoryErrorCode("EMPTY_SECTION")
    yield from emit()


def marker(identifier):
    return hashlib.sha256(identifier.encode()).hexdigest()


def lifecycle(snap):
    """Compute one visibility policy for the index, current tools and history."""
    by_id = {d.id: d for d in snap.documents}
    if len(by_id) != len(snap.documents):
        raise MemoryErrorCode("DUPLICATE_SOURCE")
    replaced = set()
    for doc in snap.documents:
        if (
            doc.memory_layer
            not in {
                "rule": {"global", "project", "task"},
                "decision": {"project", "task"},
                "knowledge": {"knowledge", "project"},
                "handoff": {"task"},
                "event": {"task", "session"},
            }[doc.kind]
        ):
            raise MemoryErrorCode("INVALID_LAYER")
        if doc.topic and doc.kind not in ("decision", "rule"):
            raise MemoryErrorCode("INVALID_TOPIC")
        for prior in doc.predecessors:
            old = by_id.get(prior)
            if old is None and marker(prior) in snap._forgotten:
                continue
            if (
                not old
                or old.kind != doc.kind
                or doc.kind not in ("decision", "rule", "handoff")
                or old.topic != doc.topic
                or old.at >= doc.at
                or prior in replaced
            ):
                raise MemoryErrorCode("BAD_SUPERSESSION")
            replaced.add(prior)
    hidden = {i: "superseded" for i in replaced | snap._archived}
    slots = defaultdict(list)
    for doc in snap.documents:
        if doc.slot and doc.id not in hidden:
            slots[doc.slot].append(doc.id)
    for ids in slots.values():
        if len(ids) > 1:
            hidden.update(dict.fromkeys(ids, "conflict"))
    return hidden


def passages(snap):
    hidden = lifecycle(snap)
    for doc in snap.documents:
        parts = list(sections(doc))
        if not parts:
            raise MemoryErrorCode("EMPTY_SOURCE")
        if doc.id in hidden:
            continue
        for block, path, _ in parts:
            title = " / ".join([doc.title] + [h.text for h in path])
            yield LancePassage(title, block.text, source_id=doc.id + ":" + block.id)


FORMAT = "personal-memory/2.1"


def load_snapshot(index):
    meta = index.metadata
    if meta.get("format") not in ("personal-memory/1", FORMAT):
        raise MemoryErrorCode("UNKNOWN_INDEX")
    snap = Snapshot.model_validate_json(meta["snapshot"])
    if meta["format"] == FORMAT:
        snap._archived = set(meta["archived"])
        snap._forgotten = set(meta["forgotten"])
    return snap


def carry_history(prev, snap):
    last = {d.id: d for d in prev.documents}
    current = {d.id for d in snap.documents}
    removed = last.keys() - current
    snap._forgotten = prev._forgotten | {marker(i) for i in removed}
    prior_states = lifecycle(prev)
    snap._archived = {
        i for i, state in prior_states.items() if i in current and state == "superseded"
    }
    for prior in prev.documents:
        if (
            prior.id in removed
            and prior.kind in ("rule", "decision")
            and current.intersection(prior.predecessors)
        ):
            raise MemoryErrorCode("BAD_SUPERSESSION")
    for doc in snap.documents:
        prior = last.get(doc.id)
        if not prior:
            if marker(doc.id) in snap._forgotten:
                raise MemoryErrorCode("REVOKED_SOURCE")
            if any(i not in current for i in doc.predecessors):
                raise MemoryErrorCode("BAD_SUPERSESSION")
        elif (prior.kind, prior.source, prior.topic, prior.supersedes) != (
            doc.kind,
            doc.source,
            doc.topic,
            doc.supersedes,
        ):
            raise MemoryErrorCode("SOURCE_CHANGED")
        elif prior != doc and doc.revision <= prior.revision:
            raise MemoryErrorCode("STALE_REVISION")
    # Removing a contender never promotes the surviving proposal to a decision.
    active = lifecycle(snap)
    snap._archived.update(
        i
        for i, state in prior_states.items()
        if state == "conflict" and i in current and i not in active
    )


@contextmanager
def lock(path, *, exclusive=False):
    with path.with_suffix(".lock").open("a") as stream:
        fcntl.flock(stream, fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH)
        yield


def patch(path: Path, change: Delta):
    if (
        path.is_symlink()
        or path.parent.is_symlink()
        or path.parent.stat().st_mode & 0o077
        or path.stat().st_mode & 0o077
    ):
        raise MemoryErrorCode("PRIVATE_DIRECTORY_REQUIRED")
    with lock(path), SQLiteIndex.open(path) as index:
        prev = load_snapshot(index)
        digest = index.corpus_digest
    if (change.project, change.task) != (prev.project, prev.task):
        raise MemoryErrorCode("DENIED")
    if change.base_generation != prev.generation:
        raise MemoryErrorCode("STALE_GENERATION")
    docs = {d.id: d for d in prev.documents}
    ids = [d.id for d in change.upsert] + change.remove
    if not ids or len(ids) != len(set(ids)) or not docs.keys() >= set(change.remove):
        raise MemoryErrorCode("INVALID_DELTA")
    for key in change.remove:
        del docs[key]
    for doc in change.upsert:
        docs[doc.id] = doc
    if list(docs.values()) == prev.documents:
        return {"status": "unchanged", "generation": prev.generation}
    snap = Snapshot(
        project=prev.project,
        task=prev.task,
        generation=prev.generation + 1,
        aliases=prev.aliases,
        documents=list(docs.values()),
    )
    return publish(path, snap, base=digest)


def publish(path: Path, snap: Snapshot, *, base=None):
    """Publish a complete replacement. Omissions revoke access to old items."""
    data = snap.model_dump_json()
    snap = snap.model_copy()
    snap._archived, snap._forgotten = set(), set()
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if path.parent.stat().st_mode & 0o077 or path.is_symlink():
        raise MemoryErrorCode("PRIVATE_DIRECTORY_REQUIRED")
    with lock(path, exclusive=True):
        if base is not None and not path.exists():
            raise MemoryErrorCode("STALE_GENERATION")
        if path.exists():
            with SQLiteIndex.open(path) as old:
                prev = load_snapshot(old)
                if base is not None and (
                    old.corpus_digest != base or old.metadata["format"] != FORMAT
                ):
                    raise MemoryErrorCode("STALE_GENERATION")
                if old.metadata["format"] == FORMAT and prev.model_dump_json() == data:
                    return {"status": "unchanged", "generation": snap.generation}
                if (prev.project, prev.task) != (snap.project, snap.task):
                    raise MemoryErrorCode("DENIED")
                if snap.generation <= prev.generation:
                    raise MemoryErrorCode("STALE_GENERATION")
                carry_history(prev, snap)
                if base is not None:
                    before = {d.id: d for d in prev.documents}
                    hidden = lifecycle(prev).keys() | lifecycle(snap).keys()
                    keep = {
                        d.id
                        for d in snap.documents
                        if d.id not in hidden and before.get(d.id) == d
                    }
                    versions = old.metadata.get("versions", {})
        meta = {
            "format": FORMAT,
            "snapshot": data,
            "archived": sorted(snap._archived),
            "forgotten": sorted(snap._forgotten),
        }
        if base is not None:
            meta["versions"] = {k: versions.get(k, base) for k in sorted(keep)}
        digest = hashlib.sha256(
            json.dumps(meta, ensure_ascii=False).encode()
        ).hexdigest()
        with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
            staged = Path(tmp) / "index.sqlite"
            if base is None:
                index = SQLiteIndex.create(
                    staged, passages(snap), corpus_digest=digest, metadata=meta
                )
            else:
                from incremental import revise

                rebuilt = revise(path, staged, snap, keep, meta, digest)
                index = SQLiteIndex.open(staged, corpus_digest=digest)
            with index as idx:
                if not idx.check_integrity():
                    raise MemoryErrorCode("INVALID_INDEX")
            staged.chmod(0o600)
            os.replace(staged, path)
    return {
        "status": "published",
        "generation": snap.generation,
        "documents": len(snap.documents),
        **(
            {"indexed_passages": rebuilt, "retained_documents": len(keep)}
            if base is not None
            else {}
        ),
    }
