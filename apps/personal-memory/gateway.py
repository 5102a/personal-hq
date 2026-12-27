"""Private Linux broker. The operator binds each credential to one snapshot and audience."""

import asyncio
import hashlib
import json
import os
import socket
import sqlite3
import stat
import struct
import time
from collections import OrderedDict
from contextlib import asynccontextmanager, closing
from typing import Literal

from pydantic import Field

from journal import CONTRIBUTIONS, operate, trace_search
from memory import TOOLS, query, verify_current
from snapshot import Id, MemoryErrorCode, Model
from tiers import TierSession


class Grant(Model):
    home: Id
    project: Id
    task: Id
    audience: Id
    allow: list[Literal["propose", "capture", "handoff", "feedback"]] = Field(
        default_factory=list
    )


def failure(code):
    return {"status": "error", "error": code, "items": []}


def private(path, kind):
    info = path.lstat()
    if not kind(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise MemoryErrorCode("DENIED")
    return info


def peer(writer):
    if not hasattr(socket, "SO_PEERCRED"):
        raise MemoryErrorCode("DENIED")
    sock = writer.get_extra_info("socket")
    _, uid, _ = struct.unpack(
        "3i", sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
    )
    if uid != os.getuid():
        raise MemoryErrorCode("DENIED")


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, allow_nan=False).encode() + b"\n"


async def request(root, credential, action, args, progress=None):
    """One Unix connection per call. Closing it also cancels this subscriber."""
    try:
        private(root, stat.S_ISDIR)
        private(credential, stat.S_ISREG)
        private(root / "memory.sock", stat.S_ISSOCK)
        secret = credential.read_bytes()
        if len(secret) != 32:
            return failure("DENIED")
        reader, writer = await asyncio.open_unix_connection(
            root / "memory.sock", limit=4 << 20
        )
        with closing(writer):
            peer(writer)
            writer.write(encode([secret.hex(), action, args, progress is not None]))
            await writer.drain()
            async with asyncio.timeout(420):
                while True:
                    frame = json.loads(await reader.readline())
                    if "progress" not in frame:
                        return frame
                    if progress:
                        await progress(frame["progress"])
    except MemoryErrorCode as exc:
        return failure(str(exc))
    except (OSError, ValueError):
        return failure("SERVICE_UNAVAILABLE")


class Scheduler:
    """Serve at most 64 candidates per turn. A new request may pass two continuations."""

    def __init__(self, pools):
        self.pools = pools
        self.waiting = {}
        self.running = False
        self.sequence = 0

    @property
    def epoch(self):
        return self.pools.epoch

    @property
    def packed_layers(self):
        return self.pools.packed_layers

    async def score(self, model, count, query_text, chunks):
        scores, load = [], 0
        for start in range(0, len(chunks), 16):
            async with self.turn(start):
                part, cold = await self.pools.score(
                    model, count, query_text, chunks[start : start + 16]
                )
                scores.extend(part)
                load += cold
        return scores, load

    @asynccontextmanager
    async def turn(self, start):
        self.sequence += 1
        key = (self.sequence + (2 if start else 0), bool(start))
        ready = self.waiting[key] = asyncio.Event()
        if not self.running:
            self.running = True
            ready.set()
        try:
            await ready.wait()
            yield
        finally:
            del self.waiting[key]
            if ready.is_set():
                if self.waiting:
                    self.waiting[min(self.waiting)].set()
                else:
                    self.running = False


class Broker:
    def __init__(self, root, pools, scorer=None):
        self.root = root
        self.pools = Scheduler(pools) if pools else None
        self.scorer = scorer
        self.sessions = OrderedDict()
        self.pending = {}
        self.policy = None
        self.clients = set()
        self.last_used = time.monotonic()

    def authorize(self, credential):
        private(self.root, stat.S_ISDIR)
        path = self.root / "grants.json"
        info = private(path, stat.S_ISREG)
        data = path.read_bytes()
        revision = (info.st_ino, info.st_ctime_ns, hashlib.sha256(data).digest())
        if revision != self.policy:
            self.sessions.clear()
            self.policy = revision
        if not isinstance(credential, str) or len(credential) != 64:
            raise MemoryErrorCode("DENIED")
        grant = json.loads(data).get(
            hashlib.sha256(bytes.fromhex(credential)).hexdigest()
        )
        if not grant:
            raise MemoryErrorCode("DENIED")
        return Grant.model_validate(grant), revision

    async def dispatch(self, credential, action, args, notify, send):
        start = time.monotonic()
        grant, revision = self.authorize(credential)
        if action == "capabilities":
            return await send({"status": "ok", "allow": grant.allow})
        if action in CONTRIBUTIONS and action not in grant.allow:
            raise MemoryErrorCode("DENIED")
        if (action not in TOOLS and action not in grant.allow) or not isinstance(
            args, dict
        ):
            raise MemoryErrorCode("INVALID_ARGUMENT")
        if (args.get("project"), args.get("task")) != (grant.project, grant.task):
            raise MemoryErrorCode("DENIED")
        req = (TOOLS if action in TOOLS else CONTRIBUTIONS)[action][0].model_validate(
            args
        )
        actor = hashlib.sha256(
            ("feedback:" + credential + ":" + grant.audience).encode()
        ).hexdigest()
        db = self.root / grant.home / "memory.sqlite"
        private(db.parent, stat.S_ISDIR)
        stamp = private(db, stat.S_ISREG)

        def check():
            if self.authorize(credential) != (grant, revision):
                raise MemoryErrorCode("DENIED")
            verify_current(db, stamp)

        if action in CONTRIBUTIONS:
            check()
            result = operate(db, action, req, actor)
            check()
            return await send(result)

        scope = (
            grant.home,
            grant.project,
            grant.task,
            grant.audience,
            revision,
            stamp.st_dev,
            stamp.st_ino,
            stamp.st_ctime_ns,
            getattr(self.pools, "epoch", 0),
        )
        if scope not in self.sessions:
            self.sessions[scope] = TierSession()
            if len(self.sessions) > 8:
                self.sessions.popitem(last=False)
        self.sessions.move_to_end(scope)
        session = self.sessions[scope]
        streaming = notify and getattr(req, "progressive", False)
        key = (scope, action, req.model_dump_json())
        queue = asyncio.Queue()
        joined = key in self.pending
        if not joined:
            listeners = set()

            async def broadcast(event):
                for listener in listeners:
                    listener.put_nowait(event)

            job = asyncio.create_task(
                query(
                    db,
                    action,
                    args,
                    self.scorer,
                    pools=self.pools,
                    session=session,
                    progress=broadcast if getattr(req, "progressive", False) else None,
                )
            )
            self.pending[key] = job, listeners

            def finish(task):
                for listener in listeners:
                    listener.put_nowait(None)
                if not task.cancelled():
                    task.exception()

            job.add_done_callback(finish)
        else:
            job, listeners = self.pending[key]
        listeners.add(queue)
        try:
            while not job.done() or not queue.empty():
                event = await queue.get()
                if event is None:
                    break
                if streaming:
                    check()
                    await send({"progress": event})
            result = job.result()
            check()
            if joined and "metrics" in result:
                result = dict(
                    result, metrics=dict(result["metrics"], coalesced=True, batches=0)
                )
            if (
                action == "search"
                and "feedback" in grant.allow
                and result["status"] != "error"
            ):
                result = trace_search(
                    db, actor, result, round((time.monotonic() - start) * 1000)
                )
                check()
            await send(result)
        finally:
            listeners.remove(queue)
            if not listeners:
                self.pending.pop(key)
                if not job.done():
                    job.cancel()
                    await asyncio.gather(job, return_exceptions=True)

    async def handle(self, reader, writer):
        async def send(frame):
            writer.write(encode(frame))
            await asyncio.wait_for(writer.drain(), 5)

        current = asyncio.current_task()
        self.clients.add(current)
        with closing(writer):
            try:
                if len(self.clients) > 32:
                    return await send(failure("BUSY"))
                peer(writer)
                packet = json.loads(await asyncio.wait_for(reader.readline(), 5))
                if not isinstance(packet, list) or len(packet) != 4:
                    raise MemoryErrorCode("INVALID_ARGUMENT")
                work = asyncio.create_task(self.dispatch(*packet, send))
                disconnect = asyncio.create_task(reader.read(1))
                try:
                    await asyncio.wait(
                        [work, disconnect],
                        return_when=asyncio.FIRST_COMPLETED,
                        timeout=410,
                    )
                    if work.done():
                        work.result()
                    elif not disconnect.done():
                        await send(failure("TIMEOUT"))
                finally:
                    work.cancel()
                    disconnect.cancel()
                    await asyncio.gather(work, disconnect, return_exceptions=True)
            except MemoryErrorCode as exc:
                await send(failure(str(exc)))
            except (ValueError, TypeError, KeyError, AttributeError, RecursionError):
                await send(failure("INVALID_ARGUMENT"))
            except (OSError, sqlite3.Error):
                if not writer.is_closing():
                    writer.write(encode(failure("SERVICE_UNAVAILABLE")))
            finally:
                self.clients.discard(current)
                self.last_used = time.monotonic()

    async def release_idle(self, seconds=900):
        while True:
            await asyncio.sleep(max(0.01, self.last_used + seconds - time.monotonic()))
            if not self.clients and time.monotonic() - self.last_used >= seconds:
                self.sessions.clear()
                if self.pools:
                    async with self.pools.turn(0):
                        await self.pools.pools.close()
            self.last_used = time.monotonic()

    async def run(self):
        private(self.root, stat.S_ISDIR)
        path = self.root / "memory.sock"
        with closing(socket.socket(socket.AF_UNIX)) as sock:
            sock.bind(str(path))
            try:
                path.chmod(0o600)
                async with await asyncio.start_unix_server(
                    self.handle, sock=sock
                ) as server:
                    idle = asyncio.create_task(self.release_idle())
                    try:
                        await server.serve_forever()
                    finally:
                        idle.cancel()
                        await asyncio.gather(idle, return_exceptions=True)
            finally:
                path.unlink(missing_ok=True)
                clients = list(self.clients)
                for client in clients:
                    client.cancel()
                await asyncio.gather(*clients, return_exceptions=True)
