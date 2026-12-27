import asyncio
import os
import sys
import tempfile
import unittest
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from memory import TOOLS, Search, merge_hits, query
from snapshot import MemoryErrorCode, Snapshot, publish

HERE = Path(__file__).resolve().parent
SCOPE = {"project": "demo", "task": "release-17"}
QUESTION = "相同任务可以免除重复确认吗？"


class MemoryTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db = Path(tmp.name) / "memory.sqlite"
        self.snap = Snapshot.model_validate_json((HERE / "demo.json").read_bytes())
        publish(self.db, self.snap)

    async def ask(self, action, **kwargs):
        return await query(self.db, action, SCOPE | kwargs)

    async def test_default_recall_references_and_aliases(self):
        req = Search(**SCOPE, query="Poplar")
        self.assertEqual((req.mode, req.limit), ("recall", 10))
        raw = await self.ask("search", query=req.query, mode="fast")
        self.assertEqual(raw["status"], "empty")
        self.snap.generation += 1
        self.snap.aliases["Poplar"] = "白杨导出器"
        publish(self.db, self.snap)
        result = await self.ask("search", query=req.query, mode="fast", limit=1)
        self.assertEqual(result["metrics"]["aliases"], 1)
        self.assertEqual(len(result["items"]), 1)
        self.assertTrue(result["more_refs"])
        refs = result["more_refs"] + [result["items"][0]["ref"]]
        self.assertEqual(len(set(refs)), result["metrics"]["sections"])
        records = [(await self.ask("read", ref=r))["items"][0] for r in refs]
        self.assertIn("new-cap", {i["document"] for i in records})
        self.assertNotIn("old-cap", {i["document"] for i in records})

    def test_preserve_first_round_when_final_frontier_drops_it(self):
        final = [{"source_id": "B", "jev_score": 0.5}]
        first = {"A": {"source_id": "A", "jev_score": 0.9}, "B": {"source_id": "B"}}
        self.assertEqual(merge_hits(final, first), final + [first["A"]])

    async def test_restore_section_and_reread(self):
        hit = (await self.ask("search", query=QUESTION, limit=1, mode="fast"))["items"][
            0
        ]
        self.assertEqual(hit["block"], "b")
        self.assertEqual(hit["blocks"], ["a", "b", "c"])
        self.assertEqual(hit["heading"], ["发布管理", "变更范围"])
        self.assertNotIn("沙盒", hit["text"])
        self.assertIn("否则重新申请", hit["text"])
        self.assertEqual((await self.ask("read", ref=hit["ref"]))["items"], [hit])

    async def test_context_and_history(self):
        current = (await self.ask("decisions"))["items"]
        self.assertEqual([i["document"] for i in current], ["new-cap"])
        context = (await self.ask("context"))["items"]
        self.assertEqual({i["kind"] for i in context}, {"rule", "handoff", "decision"})
        self.assertNotIn("500 条", str(context))
        timeline = (await self.ask("timeline"))["items"]
        self.assertEqual(timeline[-1]["state"], "superseded")
        self.assertNotIn("ref", timeline[-1])
        self.assertNotIn(
            "old-cap", str(await self.ask("search", query="单次上限", mode="fast"))
        )
        for item in context:
            read = (await self.ask("read", ref=item["ref"]))["items"][0]
            self.assertEqual(read["text"], item["text"])

    async def test_scope_and_supersession_cannot_be_rewritten(self):
        other = self.snap.model_copy(deep=True)
        other.generation += 1
        other.task = "other"
        with self.assertRaisesRegex(MemoryErrorCode, "DENIED"):
            publish(self.db, other)
        other.task = self.snap.task
        other.documents = [d for d in other.documents if d.id != "new-cap"]
        with self.assertRaisesRegex(MemoryErrorCode, "BAD_SUPERSESSION"):
            publish(self.db, other)
        other.documents = [d for d in other.documents if d.id != "old-cap"]
        publish(self.db, other)
        self.assertEqual((await self.ask("decisions"))["items"], [])

    async def test_published_replacement_invalidates_old_refs(self):
        initial = (await self.ask("context"))["items"][0]
        new = self.snap.model_copy(deep=True)
        new.generation += 1
        new.documents[-1].revision += 1
        new.documents[-1].blocks[0].text = "复验结束，请等待用户确认。"
        publish(self.db, new)
        self.assertEqual(
            (await self.ask("read", ref=initial["ref"]))["error"], "STALE_REFERENCE"
        )
        self.assertIn("复验结束", str(await self.ask("context")))
        self.assertNotIn("下一步核对", str(await self.ask("context")))

    async def test_private_files_and_safe_error_messages(self):
        self.db.chmod(0o644)
        self.assertEqual(
            (await self.ask("context"))["error"], "PRIVATE_DIRECTORY_REQUIRED"
        )
        self.db.chmod(0o600)
        self.db.write_bytes(b"invalid index")
        self.assertEqual(
            await self.ask("timeline"),
            {"status": "error", "items": [], "error": "INDEX_UNAVAILABLE"},
        )

    async def test_deny_cross_scope_and_untrusted_arguments(self):
        for name in TOOLS:
            args = (
                {"query": QUESTION}
                if name == "search"
                else {"ref": "unknown"}
                if name == "read"
                else {}
            )
            for other in ({"task": "elsewhere"}, {"project": "other"}):
                result = await self.ask(name, **args, **other)
                self.assertEqual(
                    result, {"status": "error", "error": "DENIED", "items": []}
                )
        for bad in (
            {"query": " "},
            {"limit": 0},
            {"mode": "external"},
            {"socket": "other"},
            {"project": "../demo"},
            {"role": "owner"},
            {"query": None},
        ):
            result = await self.ask("search", **({"query": QUESTION} | bad))
            self.assertEqual(result["error"], "INVALID_ARGUMENT")

    async def test_atomic_replace_revoke_and_replay(self):
        self.assertEqual(publish(self.db, self.snap)["status"], "unchanged")
        ref = (await self.ask("decisions"))["items"][0]["ref"]
        change = self.snap.model_copy(deep=True)
        change.generation += 1
        change.documents[0].blocks[2].text = "未经审核的改变"
        with self.assertRaisesRegex(MemoryErrorCode, "STALE_REVISION"):
            publish(self.db, change)
        self.assertEqual((await self.ask("read", ref=ref))["status"], "ok")
        change.documents[0].revision += 1
        change.documents[0].blocks[-1].id = "b"
        with self.assertRaisesRegex(MemoryErrorCode, "DUPLICATE_BLOCK"):
            publish(self.db, change)
        self.assertEqual(
            (await self.ask("context"))["generation"], self.snap.generation
        )
        change.documents = []
        publish(self.db, change)
        self.assertEqual((await self.ask("read", ref=ref))["error"], "STALE_REFERENCE")
        self.assertEqual(
            (await self.ask("search", query=QUESTION, mode="fast"))["status"], "empty"
        )
        with self.assertRaisesRegex(MemoryErrorCode, "STALE_GENERATION"):
            publish(self.db, self.snap)

    async def test_missing_socket_and_empty_results(self):
        result = await query(
            self.db,
            "search",
            SCOPE | {"query": QUESTION, "mode": "deep"},
            self.db.parent / "missing.sock",
        )
        self.assertEqual(result["status"], "partial")
        self.assertEqual(result["gaps"], ["SCORER_UNAVAILABLE"])
        self.assertEqual(result["metrics"]["scorer"], "none")
        self.assertTrue(result["items"])
        self.assertEqual(
            (await self.ask("search", query="noSuchSyntheticWord", mode="fast"))[
                "status"
            ],
            "empty",
        )

    async def test_mcp_stdio(self):
        params = StdioServerParameters(
            command=sys.executable,
            args=["-B", str(HERE / "pm.py"), "mcp", "--home", str(self.db.parent)],
        )
        async with (
            asyncio.timeout(40),
            stdio_client(params) as streams,
            ClientSession(*streams) as session,
        ):
            await session.initialize()
            names = [t.name for t in (await session.list_tools()).tools]
            self.assertEqual(set(names), {"memory_" + n for n in TOOLS})
            res = await session.call_tool(
                "memory_search", SCOPE | {"query": QUESTION, "mode": "fast"}
            )
            self.assertFalse(res.isError)
            ref = res.structuredContent["items"][0]["ref"]
            read = await session.call_tool("memory_read", SCOPE | {"ref": ref})
            self.assertEqual(
                read.structuredContent["items"][0]["blocks"], ["a", "b", "c"]
            )
            denied = await session.call_tool(
                "memory_context", SCOPE | {"task": "other"}
            )
            self.assertTrue(denied.isError)
            self.assertEqual(denied.structuredContent["error"], "DENIED")

    @unittest.skipUnless(
        os.getenv("PM_TEST_SOCKET"), "No local model socket configured"
    )
    async def test_real_models(self):
        for mode, model in [("standard", "liquid"), ("deep", "nemotron")]:
            result = await query(
                self.db,
                "search",
                SCOPE | {"query": "白杨导出器为什么延期？", "mode": mode},
                os.environ["PM_TEST_SOCKET"],
            )
            self.assertEqual(result["status"], "ok")
            self.assertEqual(result["metrics"]["scorer"], model)
            self.assertIn("issue", [i["document"] for i in result["items"][:2]])
            if mode == "deep":
                self.assertIn("review", [i["document"] for i in result["items"][:3]])
                self.assertGreaterEqual(result["metrics"]["hops"], 1)


if __name__ == "__main__":
    unittest.main()
