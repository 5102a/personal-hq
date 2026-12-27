"""Session caches and progressive, scoped evidence delivery."""

import json
import sys
import tempfile
import unittest
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from benchmark import SCOPE, corpus
from memory import query
from snapshot import publish
from test_tiers import Scores
from tiers import TierSession


class ProgressTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db = Path(tmp.name) / "memory.sqlite"
        self.session = TierSession()
        self.scorer = Scores()
        self.events = []
        self.args = SCOPE | {"query": "验证清单", "progressive": True}

    def prepare(self, n=12):
        self.snap = corpus(
            {"documents": {f"item-{i}": f"验证清单第 {i} 条" for i in range(n)}}
        )
        publish(self.db, self.snap)

    async def capture(self, event):
        self.events.append(event)

    async def ask(self, **overrides):
        return await query(
            self.db,
            "search",
            self.args | overrides,
            pools=self.scorer,
            session=self.session,
            progress=self.capture,
        )

    async def test_intermediate_evidence_and_final_equivalence(self):
        self.prepare(260)
        for mode, stages in {
            "quick": ["lexical"],
            "balanced": ["lexical", "d1_full"],
            "wide": ["lexical", "d1_64"],
            "recall": ["lexical", "d1_64", "d1_full"],
        }.items():
            self.session = TierSession()
            self.events.clear()
            result = await self.ask(mode=mode)
            plain = await query(
                self.db,
                "search",
                self.args | {"progressive": False, "mode": mode},
                pools=Scores(),
            )
            self.assertEqual(result["status"], "ok")
            self.assertEqual([r["stage"] for r in self.events], stages)
            self.assertEqual(result["items"], plain["items"])
            self.assertEqual(result["more_refs"], plain["more_refs"])
            for frame in self.events:
                self.assertTrue(frame["provisional"])
                self.assertEqual(len(frame["items"]), 3)
                item = frame["items"][0]
                read = await query(self.db, "read", SCOPE | {"ref": item["ref"]})
                self.assertEqual(item["text"], read["items"][0]["text"])

    async def test_exact_cache_no_replay_or_mutation_and_lru(self):
        self.prepare()
        first = await self.ask()
        original = first["items"][0]["text"]
        first["items"][0]["text"] = "污染"
        await self.ask(query="清单")
        count = len(self.scorer.calls)
        self.events.clear()
        second = await self.ask()
        self.assertTrue(second["metrics"]["cache_hit"])
        self.assertEqual(second["metrics"]["batches"], 0)
        self.assertEqual(second["items"][0]["text"], original)
        self.assertFalse(self.events)
        self.assertEqual(len(self.scorer.calls), count)
        changed = await self.ask(limit=1)
        self.assertFalse(changed["metrics"]["cache_hit"])
        self.assertTrue(changed["metrics"]["lexical_hit"])
        self.assertEqual(changed["metrics"]["batches"], 0)
        self.assertEqual(changed["metrics"]["reused_batches"], 6)
        self.assertEqual(len(changed["items"]), 1)
        self.assertEqual(len(self.events[0]["items"]), 1)
        self.events.clear()
        self.assertEqual((await self.ask(task="other"))["error"], "DENIED")
        self.assertFalse(self.events)
        for i in range(8):
            await self.ask(query=f"验证清单第 {i} 条")
        self.assertEqual(len(self.session.questions), 8)
        self.assertFalse((await self.ask())["metrics"]["cache_hit"])

    async def test_no_partial_or_stale_results(self):
        self.prepare()
        self.scorer.fail = "nemotron"
        self.assertEqual((await self.ask())["status"], "partial")
        self.scorer.fail = None
        self.assertFalse((await self.ask())["metrics"]["cache_hit"])
        self.assertTrue((await self.ask())["metrics"]["cache_hit"])
        self.db.chmod(0o644)
        self.assertEqual((await self.ask())["error"], "PRIVATE_DIRECTORY_REQUIRED")
        self.db.chmod(0o600)
        self.snap.generation += 1
        self.snap.documents = []
        publish(self.db, self.snap)
        self.events.clear()
        self.assertEqual((await self.ask())["status"], "empty")
        self.assertFalse(self.events)
        self.assertFalse((await self.ask())["metrics"]["cache_hit"])

    async def test_replace_during_progress_stops_delivery(self):
        self.prepare()

        async def replace(event):
            self.events.append(event)
            self.snap.generation += 1
            self.snap.documents = []
            publish(self.db, self.snap)

        result = await query(
            self.db,
            "search",
            self.args,
            pools=self.scorer,
            session=self.session,
            progress=replace,
        )
        self.assertEqual(result["error"], "SNAPSHOT_CHANGED")
        self.assertFalse(result["items"])
        self.assertEqual(len(self.events), 1)
        self.assertFalse(self.scorer.calls)

    async def test_mcp_opt_in_and_legacy_clients(self):
        self.prepare()
        params = StdioServerParameters(
            command=sys.executable,
            args=[
                "-B",
                str(Path(__file__).with_name("pm.py")),
                "mcp",
                "--home",
                str(self.db.parent),
            ],
        )

        async def update(step, total, message):
            self.events.append(json.loads(message))

        async with stdio_client(params) as streams, ClientSession(*streams) as client:
            await client.initialize()
            for args in [
                self.args | {"task": "other"},
                self.args | {"progressive": False},
            ]:
                await client.call_tool("memory_search", args, progress_callback=update)
            self.assertFalse(self.events)
            response = await client.call_tool(
                "memory_search", self.args, progress_callback=update
            )
            self.assertEqual(response.structuredContent["status"], "partial")
            self.assertEqual([x["stage"] for x in self.events], ["lexical"])
            self.assertTrue(self.events[0]["items"][0]["text"])
