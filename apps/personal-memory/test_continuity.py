"""Synthetic cross-session handoffs and current-vs-historical visibility."""

import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from zleap.sag2 import SQLiteIndex

from memory import query
from snapshot import MemoryErrorCode, Snapshot, passages, publish
from test_tiers import Scores
from tiers import TIERS, TierSession

SCOPE = {"project": "demo", "task": "river"}
QUERY = "蓝河 接下来执行部署"


def record(doc_id, day, text, kind="handoff", **extra):
    return dict(
        id=doc_id,
        revision=1,
        source="agent",
        kind=kind,
        title="蓝河记录",
        at=f"2026-01-{day:02}T10:00:00+08:00",
        blocks=[{"id": "next", "text": text}],
        **extra,
    )


def snapshot(generation, *docs):
    return Snapshot.model_validate_json(
        json.dumps(dict(**SCOPE, generation=generation, documents=docs))
    )


class ContinuityTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db = Path(tmp.name) / "memory.sqlite"
        self.first = record("early", 1, "蓝河 接下来执行部署，旧口令红枫")
        self.last = record("pause", 2, "蓝河已暂停，仅核对回执。", supersedes="early")
        self.last["blocks"].extend(
            {"id": k, "text": v}
            for k, v in [
                ("goal", "复核蓝河"),
                ("progress", "已完成检查"),
                ("blockers", "待回执"),
                ("constraints", "不得发布"),
            ]
        )
        self.decision = record("decision", 1, "仅核验", "decision", topic="stage")
        self.session = TierSession()
        self.pools = Scores()

    async def call(self, action, **args):
        return await query(
            self.db, action, SCOPE | args, session=self.session, pools=self.pools
        )

    async def test_two_fresh_mcp_processes_and_explicit_history(self):
        publish(self.db, snapshot(1, self.first, self.decision))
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
        model_dir = os.getenv("PM_TEST_MODEL_DIR")
        if model_dir:
            params.args.extend(["--model-dir", model_dir])
        async with asyncio.timeout(240 if model_dir else 50):
            async with stdio_client(params) as streams, ClientSession(*streams) as one:
                await one.initialize()
                old = (await one.call_tool("memory_context", SCOPE)).structuredContent[
                    "resume"
                ]
                self.assertIn("执行部署", old["fields"]["next"])
            publish(self.db, snapshot(2, self.first, self.last, self.decision))
            async with stdio_client(params) as streams, ClientSession(*streams) as two:
                await two.initialize()

                async def run(action, **args):
                    return (
                        await two.call_tool("memory_" + action, SCOPE | args)
                    ).structuredContent

                ctx = await run("context")
                resume = ctx["resume"]
                self.assertEqual(resume["state"], "available")
                self.assertEqual(
                    set(resume["fields"]),
                    {"goal", "progress", "next", "blockers", "constraints"},
                )
                self.assertEqual(len(resume["decisions"]), 1)
                self.assertNotIn("红枫", str(ctx))
                self.assertIn(
                    "已暂停", (await run("read", ref=resume["ref"]))["items"][0]["text"]
                )
                self.assertEqual(
                    (await run("read", ref=old["ref"]))["error"], "STALE_REFERENCE"
                )
                self.assertEqual(
                    (await run("context", task="other"))["error"], "DENIED"
                )
                self.assertNotIn(
                    "红枫", str(await run("search", query=QUERY, mode="fast"))
                )
                history = (await run("timeline"))["items"]
                earlier = next(d for d in history if d["document"] == "early")
                self.assertEqual(earlier["state"], "superseded")
                self.assertNotIn("ref", earlier)
                self.assertIn("红枫", earlier["text"])
                if model_dir:
                    frames = []

                    async def collect(step, total, message):
                        frames.append(json.loads(message))

                    args = SCOPE | {"query": QUERY, "progressive": True}
                    ranked = (
                        await two.call_tool(
                            "memory_search", args, progress_callback=collect
                        )
                    ).structuredContent
                    self.assertEqual(ranked["status"], "ok")
                    self.assertEqual(ranked["metrics"]["scorer"], "liquid+nemotron")
                    self.assertTrue(frames)
                    self.assertNotIn("红枫", str((frames, ranked)))
                    self.assertTrue(
                        (await run("search", query=QUERY))["metrics"]["cache_hit"]
                    )
                rival = record("opposed", 3, "蓝河执行发布")
                publish(
                    self.db, snapshot(3, self.first, self.last, rival, self.decision)
                )
                self.assertEqual(
                    (await run("context"))["resume"]["state"], "needs_confirmation"
                )
                self.assertEqual(
                    (await run("read", ref=resume["ref"]))["error"], "STALE_REFERENCE"
                )
                publish(self.db, snapshot(4, self.first))
                self.assertEqual(
                    (await run("context"))["resume"]["state"], "no_handoff"
                )
                self.assertEqual((await run("search", query=QUERY))["items"], [])
                self.assertNotIn("已暂停", str(await run("timeline")))

    async def test_current_search_never_passes_history_to_any_tier(self):
        snap = snapshot(1, self.first, self.last)
        publish(self.db, snap)
        self.assertEqual(
            [p.source_id.split(":")[0] for p in passages(snap)], ["pause"] * 5
        )
        frames = []

        async def preview(event):
            frames.append(event)

        for mode in TIERS:
            result = await query(
                self.db,
                "search",
                SCOPE | {"mode": mode, "query": QUERY, "progressive": True},
                session=self.session,
                pools=self.pools,
                progress=preview,
            )
            self.assertEqual(result["status"], "ok")
            self.assertEqual([x["document"] for x in result["items"]], ["pause"])
            self.assertNotIn("红枫", str(result))
        self.assertTrue(frames)
        self.assertNotIn("红枫", str(frames))
        digest = result["items"][0]["ref"].split(":")[0]
        for block in ("next", "@document"):
            self.assertEqual(
                (await self.call("read", ref=f"{digest}:early:{block}"))["error"],
                "STALE_REFERENCE",
            )

    async def test_unlinked_competitors_need_confirmation_then_resolution(self):
        rival = record("rival", 2, "蓝河禁止发布")
        publish(self.db, snapshot(1, self.first, rival))
        ctx = await self.call("context")
        self.assertEqual(ctx["status"], "partial")
        self.assertEqual(
            ctx["resume"],
            {"state": "needs_confirmation", "conflicts": ["early", "rival"]},
        )
        self.assertEqual(ctx["items"], [])
        result = await self.call("search", query=QUERY)
        self.assertEqual(result["items"], [])
        self.assertEqual(result["gaps"], ["CONFLICT"])
        self.assertFalse(self.pools.calls)
        history = (await self.call("timeline"))["items"]
        self.assertTrue(
            all(x["state"] == "conflict" and "ref" not in x for x in history)
        )
        resolved = record("confirmed", 3, "蓝河只读复查", supersedes=["rival", "early"])
        publish(self.db, snapshot(2, self.first, rival, resolved))
        self.assertEqual(
            (await self.call("context"))["resume"]["fields"]["next"], "蓝河只读复查"
        )
        self.assertNotIn("红枫", str(await self.call("search", query=QUERY)))

    async def test_same_topic_conflict_and_isolation(self):
        rival = record("rival", 2, "推进", "decision", topic="stage")
        independent = record("model", 2, "可用", "decision", topic="engine")
        publish(self.db, snapshot(1, self.decision, rival, independent, self.first))
        active = await self.call("decisions")
        self.assertEqual([d["document"] for d in active["items"]], ["model"])
        self.assertEqual(active["gaps"], ["CONFLICT"])
        self.assertEqual(
            (await self.call("context"))["resume"]["state"], "needs_confirmation"
        )
        wrong = record(
            "wrong", 3, "无关", "decision", topic="engine", supersedes="decision"
        )
        with self.assertRaisesRegex(MemoryErrorCode, "BAD_SUPERSESSION"):
            publish(
                self.db,
                snapshot(2, self.decision, rival, independent, self.first, wrong),
            )

    async def test_withdrawal_prevents_reactivation_and_replay(self):
        publish(self.db, snapshot(1, self.first, self.last))
        previous = await self.call("search", query=QUERY)
        self.assertTrue(
            (await self.call("search", query=QUERY))["metrics"]["cache_hit"]
        )
        publish(self.db, snapshot(2, self.first))
        self.assertEqual((await self.call("context"))["resume"]["state"], "no_handoff")
        self.assertFalse(self.session.questions)
        self.assertEqual(
            (await self.call("read", ref=previous["items"][0]["ref"]))["error"],
            "STALE_REFERENCE",
        )
        self.assertEqual((await self.call("search", query=QUERY))["status"], "empty")
        self.assertNotIn("已暂停", str(await self.call("timeline")))
        with self.assertRaisesRegex(MemoryErrorCode, "REVOKED_SOURCE"):
            publish(self.db, snapshot(3, self.first, self.last))
        publish(self.db, snapshot(3))
        self.assertEqual((await self.call("timeline"))["items"], [])
        with self.assertRaisesRegex(MemoryErrorCode, "REVOKED_SOURCE"):
            publish(self.db, snapshot(4, self.first))

    async def test_dropping_one_conflict_does_not_choose_a_winner(self):
        rival = record("rival", 1, "蓝河不得部署")
        publish(self.db, snapshot(1, self.first, rival))
        publish(self.db, snapshot(2, self.first))
        self.assertEqual((await self.call("context"))["resume"]["state"], "no_handoff")
        self.assertNotIn("红枫", str(await self.call("search", query=QUERY)))

    async def test_forgotten_ancestor_does_not_remove_current_record(self):
        publish(self.db, snapshot(1, self.first, self.last))
        publish(self.db, snapshot(2, self.last))
        self.assertEqual((await self.call("context"))["resume"]["state"], "available")
        self.assertNotIn("early", str(await self.call("timeline")))
        publish(self.db, snapshot(3, self.last, self.decision))
        self.assertNotIn("early", str(await self.call("timeline")))

    async def test_old_snapshot_cannot_feed_unfiltered_records_to_model(self):
        snap = snapshot(1, self.first, record("rival", 2, "蓝河禁止部署"))
        with SQLiteIndex.create(
            self.db,
            [],
            corpus_digest="legacy",
            metadata={
                "format": "personal-memory/1",
                "snapshot": snap.model_dump_json(),
            },
        ):
            pass
        self.db.chmod(0o600)
        self.assertEqual(
            (await self.call("search", query=QUERY))["error"], "REINDEX_REQUIRED"
        )
        self.assertFalse(self.pools.calls)
        self.assertEqual(
            (await self.call("context"))["resume"]["state"], "needs_confirmation"
        )
