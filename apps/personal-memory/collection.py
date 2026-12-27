"""Immutable, operator-selected collection of ready SQLite snapshots."""

import hashlib
import os
import stat

from pydantic import Field, TypeAdapter
from zleap.sag2 import SQLiteIndex

from snapshot import (
    FORMAT,
    Id,
    MemoryErrorCode,
    Model,
    lifecycle,
    load_snapshot,
    marker,
)


class Shard(Model):
    task: Id
    documents: int = Field(ge=0)
    passages: int = Field(ge=0)
    digest: str = Field(pattern="^[0-9a-f]{64}$")


def stamp(path):
    info = path.lstat()
    if (
        not stat.S_ISREG(info.st_mode)
        or info.st_uid != os.getuid()
        or info.st_mode & 0o077
    ):
        raise MemoryErrorCode("PRIVATE_DIRECTORY_REQUIRED")
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


class Collection:
    task = "collection"

    def __init__(self, manifest):
        manifest = manifest.absolute()
        self.root = manifest.parent
        self.files = {manifest: stamp(manifest)}
        self.verify()
        raw = manifest.read_bytes()
        self.corpus_digest = hashlib.sha256(raw).hexdigest()
        self.metadata = {"format": FORMAT}
        self.aliases = {}
        self._archived = set()
        self._forgotten = set()
        self.generation = 0
        self.project = None
        self.owners = {}
        self.documents = []
        self.total = 0
        shards = TypeAdapter(list[Shard]).validate_json(raw)
        if not shards or len({x.task for x in shards}) != len(shards):
            raise MemoryErrorCode("INVALID_MANIFEST")
        self.count = len(shards)
        for entry in shards:
            path = self.root / "indexes" / entry.task / "memory.sqlite"
            self.files[path] = stamp(path)
            self.verify_path(path)
            with SQLiteIndex.open(path, corpus_digest=entry.digest) as db:
                snap = load_snapshot(db)
                if (
                    db.metadata["format"] != FORMAT
                    or entry.documents != len(snap.documents)
                    or entry.passages != db.total
                    or snap.task != entry.task
                    or self.project not in (None, snap.project)
                ):
                    raise MemoryErrorCode("INVALID_MANIFEST")
                self.project = snap.project
                self.generation = max(self.generation, snap.generation)
                for short, full in snap.aliases.items():
                    if self.aliases.setdefault(short, full) != full:
                        raise MemoryErrorCode("ALIAS_CONFLICT")
                hidden = lifecycle(snap)
                if "conflict" in hidden.values():
                    raise MemoryErrorCode("CONFLICT")
                self._forgotten.update(snap._forgotten)
                self.total += db.total
                for doc in snap.documents:
                    if doc.id in self.owners:
                        raise MemoryErrorCode("DUPLICATE_SOURCE")
                    self.owners[doc.id] = entry.task
                    if doc.id not in hidden:
                        self.documents.append(
                            doc.model_copy(update={"supersedes": None})
                        )
        if any(marker(k) in self._forgotten for k in self.owners):
            raise MemoryErrorCode("REVOKED_SOURCE")
        if lifecycle(self):
            raise MemoryErrorCode("CONFLICT")
        self.verify()

    def verify_path(self, path):
        for parent in (self.root, self.root / "indexes", path.parent):
            info = parent.lstat()
            if (
                not stat.S_ISDIR(info.st_mode)
                or info.st_uid != os.getuid()
                or info.st_mode & 0o077
            ):
                raise MemoryErrorCode("PRIVATE_DIRECTORY_REQUIRED")

    def verify(self):
        for path, original in self.files.items():
            self.verify_path(path)
            if stamp(path) != original:
                raise MemoryErrorCode("SNAPSHOT_CHANGED")
