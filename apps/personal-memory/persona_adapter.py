"""Read-only Persona v1 memory source for a dedicated, reviewed collection."""

import argparse
import asyncio
import hashlib
import json
import os
import signal
from pathlib import Path
from typing import Literal

from pydantic import Field

from collection import Collection, stamp
from memory import query
from snapshot import INDEX_ERRORS, Alias, Id, MemoryErrorCode, Model
from tiers import TierSession

MANIFEST = {
    "manifest_version": 1,
    "id": "personal-memory",
    "name": "Personal Memory",
    "version": "0.1.0",
    "description": "Read-only context from an approved Personal Memory collection.",
    "publisher": "Personal Memory",
    "engines": {"persona": ">=202612210249", "plugin_protocol": 1},
    "runtime": {"command": "persona_adapter.py"},
    "activation_events": ["on_startup"],
    "contributes": {"memory_sources": [{"id": "memory", "name": "Personal Memory"}]},
}


class Card(Model):
    revision: int = Field(gt=0)
    subjects: list[Alias] = Field(max_length=14)
    standing: bool = False
    layer: Literal["interaction_rule", "domain_principle", "stance", "portrait", "fact"]
    domain: Literal["work", "general"]


class Share(Model):
    project: Id = Field(max_length=66)
    entries: dict[Id, Card] = Field(max_length=6250)


class Source:
    def __init__(self, root):
        self.db = Collection(root / "indexes.json")
        self.profile = root / "persona.json"
        self.version = stamp(self.profile)
        raw = self.profile.read_bytes()
        share = Share.model_validate_json(raw)
        self.cursor = hashlib.sha256(self.db.corpus_digest.encode() + raw).hexdigest()
        if share.project != self.db.project:
            raise MemoryErrorCode("DENIED")
        self.session = TierSession()
        self.entries = {}
        for doc in sorted(self.db.documents, key=lambda d: d.at, reverse=True):
            card = share.entries.get(doc.id)
            if not card or card.revision != doc.revision:
                continue
            if doc.memory_layer == "session" or (
                card.standing and doc.memory_layer != "global"
            ):
                raise ValueError("Invalid sharing scope")
            text = "\n".join(b.text for b in doc.blocks)
            if len(text) > 4096:
                raise ValueError("Publish shorter, self-contained entries")
            subjects = list(card.subjects)
            if doc.memory_layer != "global":
                subjects.append("scope:project:" + share.project)
            self.entries[doc.id] = {
                "id": "pm:" + doc.id,
                "text": text,
                "status": "active",
                "subjects": subjects,
                "facet": doc.kind,
                "layer": card.layer,
                "domain": card.domain,
                "standing": card.standing,
                "source_ref": f"{self.db.corpus_digest}:{doc.id}:@document",
                "updated_at": doc.at.isoformat(),
            }
        self.verify()

    def verify(self):
        self.db.verify()
        if stamp(self.profile) != self.version:
            raise MemoryErrorCode("SNAPSHOT_CHANGED")

    async def page(self, params):
        self.verify()
        limit = params["limit"]
        if type(limit) is not int or not 1 <= limit <= 500:
            raise ValueError("Invalid limit")
        ids = self.entries.keys()
        text = params.get("query", "").strip()
        if text:
            result = await query(
                self.db,
                "search",
                {
                    "project": self.db.project,
                    "task": "collection",
                    "query": text,
                    "mode": "fast",
                    "limit": 10,
                },
                session=self.session,
            )
            if result["status"] not in ("ok", "empty"):
                raise MemoryErrorCode("QUERY_FAILED")
            ids = dict.fromkeys(item["document"] for item in result["items"])
        rows = []
        for key in ids:
            row = self.entries.get(key)
            if not row or (
                params.get("layers") and row["layer"] not in params["layers"]
            ):
                continue
            if params.get("domain") and row["domain"] not in (
                "general",
                params["domain"],
            ):
                continue
            if params.get("projects") and self.db.project not in params["projects"]:
                continue
            rows.append(row)
        rows.sort(key=lambda r: not r["standing"])
        offset = 0
        if params.get("after"):
            token, index = params["after"].split(":")
            if token != self.cursor or not index.isdecimal():
                raise ValueError("Invalid cursor")
            offset = int(index)
            if not 0 < offset < len(rows):
                raise ValueError("Invalid offset")
        # Leave room for escaping and RPC framing under Persona's 1 MiB page cap.
        end = min(offset + min(limit, 25), len(rows))
        out = {"entries": rows[offset:end], "tagged": True, "has_more": end < len(rows)}
        if out["has_more"]:
            out["after"] = f"{self.cursor}:{end}"
        self.verify()
        return out


def send(writer, message):
    writer.write((json.dumps(message, ensure_ascii=False) + "\n").encode())


async def serve(root):
    source = Source(root)
    clients = set()
    socket = root / "persona.sock"
    if socket.exists() or socket.is_symlink():
        raise FileExistsError(socket)

    async def connection(reader, writer):
        try:
            while line := await reader.readline():
                request = json.loads(line)
                method = request.get("method")
                if not method:
                    continue
                params = request.get("params") or {}
                reply = {"id": request["id"]}
                try:
                    if method == "manifest":
                        reply["result"] = MANIFEST
                    elif method == "initialize":
                        if params.get("protocol") != 1:
                            raise ValueError("wrong_protocol")
                        clients.add(writer)
                        reply["result"] = {
                            "protocol": 1,
                            "id": MANIFEST["id"],
                            "version": MANIFEST["version"],
                        }
                    elif writer not in clients:
                        raise ValueError("not_initialized")
                    elif method == "ping":
                        reply["result"] = {}
                    elif method == "memory.entries":
                        if params.get("contribution", "memory") != "memory":
                            raise ValueError("no_contribution")
                        if source is None:
                            # A failed read would let Persona reuse stale entries after withdrawal.
                            reply["result"] = {
                                "entries": [],
                                "tagged": True,
                                "has_more": False,
                            }
                        else:
                            reply["result"] = await source.page(params)
                    else:
                        raise ValueError("unknown_method")
                except (
                    ValueError,
                    KeyError,
                    TypeError,
                    AttributeError,
                    OSError,
                    MemoryErrorCode,
                ) as exc:
                    code = (
                        str(exc)
                        if str(exc)
                        in {
                            "wrong_protocol",
                            "not_initialized",
                            "no_contribution",
                            "unknown_method",
                        }
                        else "failed"
                    )
                    reply["error"] = {
                        "code": code,
                        "message": "Memory request rejected",
                    }
                send(writer, reply)
                await writer.drain()
        except (ConnectionError, ValueError, KeyError, AttributeError, TypeError):
            pass
        finally:
            clients.discard(writer)
            writer.close()

    server = await asyncio.start_unix_server(connection, path=socket)
    try:
        async with server:
            while True:
                await asyncio.sleep(1)
                try:
                    if source is not None:
                        source.verify()
                        continue
                except (*INDEX_ERRORS, MemoryErrorCode):
                    pass
                try:
                    updated = Source(root)
                except (*INDEX_ERRORS, MemoryErrorCode):
                    if source is None:
                        continue
                    updated = None
                source = updated
                for client in tuple(clients):
                    if client.is_closing():
                        continue
                    send(
                        client,
                        {
                            "event": "memory.changed",
                            "params": {"contribution": "memory"},
                        },
                    )
    finally:
        socket.unlink(missing_ok=True)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        asyncio.run(serve(parser.parse_args().root.absolute()))
    except KeyboardInterrupt:
        pass
