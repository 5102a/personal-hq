"""Synthetic regression for incremental snapshots, review and feedback."""

import asyncio
import hashlib
import json
import os
import tempfile
import unittest
from pathlib import Path

from sqlalchemy import select
from zleap.sag2 import SQLiteIndex
from zleap.sag2 import persistent as pos

from gateway import Broker
from journal import Review, operate
from memory import Scope, query
from snapshot import Delta, MemoryErrorCode, Snapshot, patch, publish
from test_gateway import PausedScores

SCOPE = {"project": "demo", "task": "release-17"}


class EvolutionTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.db = self.root / "demo" / "memory.sqlite"
        self.snap = Snapshot.model_validate_json(
            Path(__file__).with_name("demo.json").read_text()
        )
        publish(self.db, self.snap)
        self.keys = [os.urandom(32) for _ in range(3)]
        grants = {
            hashlib.sha256(k).hexdigest(): {
                **SCOPE,
                "home": "demo",
                "audience": "test",
                "allow": []
                if i == 0
                else ["feedback", "capture", "handoff", "propose"],
            }
            for i, k in enumerate(self.keys)
        }
        path = self.root / "grants.json"
        path.write_text(json.dumps(grants))
        path.chmod(0o600)
        pools = PausedScores()
        pools.release.set()
        self.server = Broker(self.root, pools)

    async def call(self, action, client=1, **kw):
        frames = []

        async def send(item):
            frames.append(item)

        await self.server.dispatch(
            self.keys[client].hex(), action, SCOPE | kw, False, send
        )
        return frames[-1]

    def delta(self, gen, **kw):
        return patch(self.db, Delta(**SCOPE, base_generation=gen, **kw))

    def admin(self, action, **kw):
        req = Review(**SCOPE, **kw) if action == "review" else Scope(**SCOPE)
        return operate(self.db, action, req)

    def physical(self):
        with SQLiteIndex.open(self.db) as idx, idx.engine.connect() as conn:
            return {
                json.loads(raw)["source_id"]: chunk
                for raw, chunk in conn.execute(
                    select(pos.entries.c.payload, pos.entries.c.chunk_id)
                )
            }

    async def test_patch_reuses_postings_and_refs_and_matches_full_rebuild(self):
        before = self.physical()
        first = await self.call("search", query="白杨导出器延期", mode="auto")
        refs = {r["document"]: r["ref"] for r in first["items"]}
        old = self.snap.documents[4]
        old.revision += 1
        old.blocks[0].text = "青藤批次正在重新核实，保持暂停。"
        old.blocks.append(
            old.blocks[0].model_copy(update={"id": "extra", "text": "请核验验收回执"})
        )
        result = self.delta(2, upsert=[old], remove=["other"])
        self.assertEqual(2, result["indexed_passages"])
        self.assertEqual(4, result["retained_documents"])
        after = self.physical()
        self.assertEqual(before["policy:a"], after["policy:a"])
        self.assertNotEqual(before["review:reason"], after["review:reason"])
        self.assertNotIn("other:other-limit", after)
        self.assertEqual(
            "STALE_REFERENCE", (await self.call("read", ref=refs["review"]))["error"]
        )
        self.assertEqual(
            refs["issue"],
            (await self.call("read", ref=refs["issue"]))["items"][0]["ref"],
        )
        self.assertFalse(
            (await self.call("search", query="白杨导出器延期", mode="auto"))["metrics"][
                "cache_hit"
            ]
        )
        self.assertEqual("unchanged", self.delta(3, upsert=[old])["status"])
        self.snap.documents.pop(-2)
        self.snap.generation = 3
        copy = self.root / "fresh" / "memory.sqlite"
        publish(copy, self.snap)
        for mode in ("fast", "auto"):
            args = {**SCOPE, "query": "青藤批次核验", "mode": mode}
            a, b = [
                await query(path, "search", args, pools=self.server.pools)
                for path in [self.db, copy]
            ]
            self.assertEqual(a["status"], "ok")
            self.assertEqual(
                [{k: v for k, v in item.items() if k != "ref"} for item in a["items"]],
                [{k: v for k, v in item.items() if k != "ref"} for item in b["items"]],
            )

    async def test_failed_patch_atomic_and_revoke(self):
        item = self.snap.documents[0]
        item.revision += 1
        item.blocks[-1].id = "b"
        for reason, gen, kw in [
            ("DUPLICATE_BLOCK", 2, {"upsert": [item]}),
            ("STALE_GENERATION", 1, {"remove": ["review"]}),
            ("INVALID_DELTA", 2, {"remove": ["unknown"]}),
        ]:
            with self.assertRaisesRegex(MemoryErrorCode, reason):
                self.delta(gen, **kw)
        self.assertEqual(2, (await self.call("context"))["generation"])
        self.delta(2, remove=["review"])
        with self.assertRaisesRegex(MemoryErrorCode, "REVOKED_SOURCE"):
            self.delta(3, upsert=[self.snap.documents[4]])

    async def test_layers(self):
        doc = self.snap.documents[0]
        doc.revision += 1
        doc.layer = "global"
        self.delta(2, upsert=[doc])
        result = await self.call("context", layers=["global"])
        self.assertEqual(["policy"], [i["document"] for i in result["items"]])
        self.assertEqual(["global"], list(result["layers"]))
        self.assertEqual("no_handoff", result["resume"]["state"])
        self.assertEqual(
            ["other", "review"],
            [
                i["document"]
                for i in (await self.call("context", layers=["knowledge"]))["items"]
            ],
        )

    async def test_proposals_are_not_authoritative(self):
        args = {
            "origin": "test",
            "notes": "随口推测\n已验证经验[gate]：先核验凭据\n已确认决策[hold]：暂停发布",
        }
        with self.assertRaisesRegex(MemoryErrorCode, "DENIED"):
            await self.call("capture", 0, **args)
        result = await self.call("capture", **args)
        self.assertEqual(len(result["items"]), 2)
        repeat = await self.call("capture", 2, **args)
        self.assertTrue(all(i["duplicate"] for i in repeat["items"]))
        self.assertNotIn("暂停发布", str(await self.call("context")))
        a, b = [r["candidate"] for r in result["items"]]
        self.admin("review", generation=2, candidate=a, decision="reject")
        self.admin("review", generation=2, candidate=b, decision="approve")
        self.assertIn("暂停发布", str(await self.call("decisions")))
        self.assertEqual([], self.admin("pending")["items"])
        with self.assertRaisesRegex(MemoryErrorCode, "SENSITIVE_INPUT"):
            await self.call(
                "capture", origin="test", notes="已验证经验[t]：密码：占位符"
            )
        with self.assertRaisesRegex(MemoryErrorCode, "INVALID_ARGUMENT"):
            await self.call("review", generation=3, candidate=a, decision="approve")

    async def test_handoff_requires_exact_replacement(self):
        old = (await self.call("context"))["resume"]["ref"]
        h = await self.call(
            "handoff",
            origin="test",
            goal="继续",
            constraints="不发布",
            progress="复核完成",
            next="归档",
        )
        kwargs = {"decision": "approve", "candidate": h["candidate"], "generation": 2}
        with self.assertRaisesRegex(MemoryErrorCode, "CONFIRM_REPLACEMENTS"):
            self.admin("review", **kwargs)
        self.admin("review", **kwargs, replaces=["handoff"])
        self.assertEqual(
            (await self.call("context", 0))["resume"]["fields"]["next"], "归档"
        )
        self.assertEqual((await self.call("read", ref=old))["error"], "STALE_REFERENCE")

    async def test_feedback_exact_trace_and_gold(self):
        args = {"query": "白杨导出器延期", "mode": "auto"}
        self.assertNotIn("trace", await self.call("search", 0, **args))
        a = await self.call("search", **args)
        b = await self.call("search", **args)
        self.assertTrue(b["metrics"]["cache_hit"])
        self.assertNotEqual(a["trace"], b["trace"])
        label = {
            "trace": a["trace"],
            "expected_refs": [a["items"][0]["ref"]],
            "retrieval": "useful",
            "answer": "correct",
        }
        with self.assertRaisesRegex(MemoryErrorCode, "UNKNOWN_TRACE"):
            await self.call("feedback", 2, **label)
        self.assertFalse((await self.call("feedback", **label))["duplicate"])
        self.assertTrue((await self.call("feedback", **label))["duplicate"])
        with self.assertRaisesRegex(MemoryErrorCode, "ALREADY_RATED"):
            await self.call("feedback", **(label | {"answer": "incorrect"}))
        self.assertEqual(self.admin("quality")["complete"], {3: 1, 10: 1})
        self.assertEqual(self.admin("quality")["labelled"], 1)
        self.assertEqual(self.admin("quality")["searches"], 2)
        self.assertNotIn(
            args["query"].encode(), self.db.with_name("review.sqlite").read_bytes()
        )
        self.delta(2, remove=["other"])
        with self.assertRaisesRegex(MemoryErrorCode, "UNKNOWN_TRACE"):
            await self.call("feedback", trace=b["trace"], retrieval="missing")

    async def test_legacy_mode_quality_accounting(self):
        await self.call("search", mode="fast", query="白杨导出器为什么延期")
        self.assertEqual(self.admin("quality")["modes"], {"fast": 1})
        self.assertEqual(self.admin("quality")["labelled"], 0)

    async def test_handoff_extraction_and_idle_release(self):
        h = await self.call(
            "handoff",
            origin="test",
            goal="继续",
            progress="已验证经验[demo]：先复核回执",
            constraints="不发布",
            next="复核",
        )
        self.assertEqual(len(h["extracted"]), 1)
        self.assertEqual(len(self.admin("pending")["items"]), 2)
        self.assertNotIn("先复核回执", str(await self.call("context")))
        released = asyncio.Event()

        async def close():
            released.set()

        self.server.pools.pools.close = close
        idle = asyncio.create_task(self.server.release_idle(0.02))
        try:
            await asyncio.wait_for(released.wait(), 1)
            self.assertFalse(self.server.sessions)
        finally:
            idle.cancel()
            await asyncio.gather(idle, return_exceptions=True)
