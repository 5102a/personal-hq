"""Shared-service isolation and scheduling, using synthetic snapshots only."""

import asyncio
import hashlib
import json
import os
import socket
import sys
import tempfile
import unittest
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from benchmark import SCOPE, corpus
from gateway import Broker, Scheduler, request
from snapshot import MemoryErrorCode, publish
from test_tiers import Scores


class PausedScores(Scores):
    epoch = packed_layers = 0

    def __init__(self):
        super().__init__()
        self.entered = asyncio.Event()
        self.release = asyncio.Event()

    async def score(self, *args):
        self.entered.set()
        await self.release.wait()
        return await super().score(*args)


class GatewayTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = self.root / "demo/memory.sqlite"
        self.snap = corpus({"documents": {str(i): f"测试说明 {i}" for i in range(130)}})
        publish(self.db, self.snap)
        self.keys = [os.urandom(32) for _ in range(3)]
        self.grants = {
            hashlib.sha256(key).hexdigest(): dict(
                home="demo", audience=audience, **SCOPE
            )
            for key, audience in zip(self.keys, ["owner", "owner", "other"])
        }
        self.policy = self.root / "grants.json"
        self.policy.write_text(json.dumps(self.grants))
        self.policy.chmod(0o600)
        self.fake = PausedScores()
        self.broker = Broker(self.root, self.fake)
        self.args = dict(**SCOPE, query="测试说明", mode="quick", progressive=True)

    async def ask(self, n, frames, **changes):
        async def send(event):
            frames.append(event)

        await self.broker.dispatch(
            self.keys[n].hex(), "search", self.args | changes, True, send
        )
        return frames[-1]

    async def test_scope_cache_and_revocation(self):
        self.fake.release.set()
        original = await self.ask(0, [])
        self.assertFalse(original["metrics"]["cache_hit"])
        other = await self.ask(2, [])
        self.assertFalse(other["metrics"]["cache_hit"])
        cached = await self.ask(1, [])
        self.assertEqual(original["items"], cached["items"])
        self.assertTrue(cached["metrics"]["cache_hit"])
        self.assertEqual(2, len(self.fake.calls))
        for changes in ({"project": "wrong"}, {"task": "wrong"}):
            with self.assertRaisesRegex(MemoryErrorCode, "DENIED"):
                await self.ask(0, [], **changes)
        self.fake.epoch += 1
        self.assertFalse((await self.ask(1, []))["metrics"]["cache_hit"])
        self.policy.write_text("{}")
        with self.assertRaisesRegex(MemoryErrorCode, "DENIED"):
            await self.ask(1, [])
        self.assertFalse(self.broker.sessions)

    async def test_revoke_in_flight_and_change_snapshot(self):
        frames = []
        task = asyncio.create_task(self.ask(0, frames))
        await asyncio.wait_for(self.fake.entered.wait(), 3)
        self.policy.write_text("{}")
        self.fake.release.set()
        with self.assertRaisesRegex(MemoryErrorCode, "DENIED"):
            await task
        self.assertTrue(all("progress" in f for f in frames))
        self.policy.write_text(json.dumps(self.grants))
        original = await self.ask(1, [])
        ref = original["items"][0]["ref"]
        self.snap.generation += 1
        self.snap.documents = []
        publish(self.db, self.snap)
        self.assertEqual((await self.ask(0, []))["status"], "empty")
        self.assertEqual(
            (await self.ask(0, [], context_refs=[ref]))["error"], "STALE_REFERENCE"
        )

    async def test_single_flight_and_cancellation(self):
        frames = [[], [], []]
        tasks = [asyncio.create_task(self.ask(i % 2, f)) for i, f in enumerate(frames)]
        await asyncio.wait_for(self.fake.entered.wait(), 3)
        tasks[0].cancel()
        with self.assertRaises(asyncio.CancelledError):
            await tasks[0]
        self.fake.release.set()
        a, b = await asyncio.gather(*tasks[1:])
        self.assertEqual(a["items"], b["items"])
        self.assertTrue(a["metrics"]["coalesced"])
        self.assertIn("progress", frames[1][0])
        self.assertEqual(1, len(self.fake.calls))
        self.assertFalse(self.broker.pending)

    async def test_turns_preserve_batch_order_and_cancel_waiter(self):
        pool = Scheduler(self.fake)

        async def score(n):
            return await pool.score(
                "liquid", 8, "test", [[{"id": i}] for i in range(n)]
            )

        long = asyncio.create_task(score(34))
        await self.fake.entered.wait()
        cancelled = asyncio.create_task(score(7))
        short = asyncio.create_task(score(3))
        await asyncio.sleep(0)
        cancelled.cancel()
        self.fake.release.set()
        await asyncio.gather(short, long)
        self.assertEqual([16, 3, 16, 2], [v[2] for v in self.fake.calls])
        self.assertEqual(34, len(long.result()[0]))
        self.assertFalse(pool.waiting)

    @unittest.skipUnless(hasattr(socket, "SO_PEERCRED"), "Linux peer credential check")
    async def test_stdio_clients_and_unix_boundary(self):
        self.fake.release.set()
        service = asyncio.create_task(self.broker.run())
        try:
            while not (self.root / "memory.sock").exists():
                if service.done():
                    await service
                await asyncio.sleep(0.01)
            path = self.root / "client"
            for i in (0, 1):
                path.write_bytes(self.keys[i])
                path.chmod(0o600)
                params = StdioServerParameters(
                    command=sys.executable,
                    args=[
                        "-B",
                        str(Path(__file__).with_name("pm.py")),
                        "mcp",
                        "--service",
                        str(self.root),
                        "--credential",
                        str(path),
                    ],
                )
                async with (
                    stdio_client(params) as streams,
                    ClientSession(*streams) as client,
                ):
                    await client.initialize()
                    self.assertEqual(len((await client.list_tools()).tools), 5)
                    result = await client.call_tool("memory_search", self.args)
                    self.assertFalse(result.isError)
                    self.assertEqual(
                        result.structuredContent["metrics"]["cache_hit"], bool(i)
                    )
            path.write_bytes(os.urandom(32))
            self.assertEqual(
                (await request(self.root, path, "context", SCOPE))["error"], "DENIED"
            )
            path.chmod(0o644)
            self.assertEqual(
                (await request(self.root, path, "context", SCOPE))["error"], "DENIED"
            )
        finally:
            service.cancel()
            await asyncio.gather(service, return_exceptions=True)
        self.assertFalse((self.root / "memory.sock").exists())
