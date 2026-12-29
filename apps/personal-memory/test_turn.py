"""Synthetic tests for scoped recall, trusted snapshots and candidate handoffs."""

import tempfile
import tomllib
import unittest
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from journal import Review, operate
from memory import Scope, query
from snapshot import MemoryErrorCode, Snapshot, publish
from tiers import TierSession
from turn import ScopedRecall, command, local_server, run_turn


class TurnTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.db = self.home / "memory.sqlite"
        self.snap = Snapshot.model_validate_json(
            Path(__file__).with_name("demo.json").read_bytes()
        )
        self.scope = {"project": self.snap.project, "task": self.snap.task}
        self.server = local_server(self.home, self.scope)
        publish(self.db, self.snap)

    def pending(self):
        return operate(self.db, "pending", Scope(**self.scope))["items"]

    def test_codex_connects_only_the_selected_source_before_turn(self):
        cmd = command("codex", self.server)
        servers = tomllib.loads(cmd[cmd.index("-c") + 1])["mcp_servers"]
        self.assertEqual(set(servers), {"work"})
        self.assertTrue(servers["work"]["required"])
        self.assertEqual(servers["work"]["args"], self.server[1:])
        self.assertNotIn("memory_search", " ".join(cmd))

    def test_claude_search_is_optional_and_serial(self):
        cmd = command("claude", self.server)
        guidance = cmd[cmd.index("--append-system-prompt") + 1]
        self.assertTrue(guidance.startswith("若选择"))
        self.assertIn("不并行", guidance)
        self.assertNotIn("memory_search", guidance)
        session = ScopedRecall(self.scope)
        hit = {"status": "ok", "items": [{"text": "北区"}]}
        self.assertIn("证据齐全", session.guide("search", hit))
        self.assertIn("合并已有", session.guide("search", hit))
        self.assertIn("冲突", session.guide("search", hit | {"gaps": ["CONFLICT"]}))

    async def test_capture_with_review_and_automatic_resume(self):
        def complete(cmd, text):
            self.assertTrue(text.endswith("检查准备进度"))
            self.assertIn("handoff", text)
            self.assertNotIn("500 条", text)
            self.assertNotIn("检查准备进度", cmd)
            return [
                {
                    "type": "item.completed",
                    "item": {"type": "agent_message", "text": "检查中"},
                },
                {
                    "type": "item.completed",
                    "item": {
                        "type": "agent_message",
                        "text": "校准已完成，待复测编号 BOX-37。",
                    },
                },
                {"type": "turn.completed"},
            ]

        a = await run_turn(
            self.db, self.scope, "codex", "检查准备进度", self.server, complete
        )
        self.assertEqual(a["handoff"]["state"], "pending")
        self.assertEqual(self.pending()[0]["origin"], "codex")
        before = await query(self.db, "context", self.scope)
        self.assertNotIn("BOX-37", str(before))
        op = Review(
            **self.scope,
            generation=before["generation"],
            candidate=a["handoff"]["candidate"],
            decision="approve",
            replaces=["handoff"],
        )
        operate(self.db, "review", op)

        def resume(cmd, text):
            self.assertIn("BOX-37", text)
            self.assertNotIn("检查中", text)
            return [
                {"type": "result", "subtype": "success", "result": "已核实 BOX-37。"}
            ]

        b = await run_turn(self.db, self.scope, "claude", "继续", self.server, resume)
        self.assertEqual(b["context_state"], "available")
        self.assertEqual(self.pending()[0]["origin"], "claude")
        self.assertNotIn(
            "已核实", str((await query(self.db, "context", self.scope))["resume"])
        )

    async def test_no_write_on_failure_or_wrong_scope(self):
        async def call(events, scope=None):
            return await run_turn(
                self.db,
                scope or self.scope,
                "claude",
                "继续",
                self.server,
                lambda cmd, text: events,
            )

        with self.assertRaisesRegex(MemoryErrorCode, "INCOMPLETE_TURN"):
            await call([{"type": "result", "subtype": "error", "result": "失败"}])
        with self.assertRaisesRegex(MemoryErrorCode, "DENIED"):
            await call([], self.scope | {"task": "different"})
        r = await call(
            [{"type": "result", "subtype": "success", "result": "密码：合成样本"}]
        )
        self.assertEqual(r["handoff"]["error"], "SENSITIVE_INPUT")
        self.assertFalse(self.pending())

    async def test_snapshot_change_during_turn(self):
        def other(cmd, text):
            self.snap.generation += 1
            publish(self.db, self.snap)
            return [{"type": "result", "subtype": "success", "result": "新候选"}]

        r = await run_turn(self.db, self.scope, "claude", "继续", self.server, other)
        self.assertEqual(r["handoff"]["error"], "SNAPSHOT_CHANGED")
        self.assertFalse(self.pending())

    async def test_fast_cache_preserves_scope_and_invalidation(self):
        session = TierSession()
        args = self.scope | {"query": "导出上限", "mode": "fast", "compact": True}

        async def ask(**kw):
            return await query(self.db, "search", args | kw, session=session)

        a = await ask()
        self.assertFalse(a["metrics"]["cache_hit"])
        ref = a["items"][0]["ref"]
        self.assertTrue((await ask())["metrics"]["cache_hit"])
        self.assertFalse((await ask(limit=1))["metrics"]["cache_hit"])
        self.assertFalse((await ask(compact=False))["metrics"]["cache_hit"])
        self.assertFalse((await ask(context_refs=[ref]))["metrics"]["cache_hit"])
        self.assertEqual((await ask(project="other"))["error"], "DENIED")
        self.snap.generation += 1
        self.snap.documents = []
        publish(self.db, self.snap)
        self.assertEqual((await ask())["status"], "empty")
        self.assertEqual((await ask(context_refs=[ref]))["error"], "STALE_REFERENCE")

    async def test_scoped_mcp_repeats_and_readback(self):
        params = StdioServerParameters(command=self.server[0], args=self.server[1:])
        async with stdio_client(params) as streams, ClientSession(*streams) as cli:
            init = await cli.initialize()
            self.assertIn("memory_search(query)", init.instructions)
            self.assertIn("memory_read(ref)", init.instructions)
            self.assertNotIn("白杨", init.instructions)
            tools = {t.name: t for t in (await cli.list_tools()).tools}
            self.assertEqual(set(tools), {"memory_search", "memory_read"})
            self.assertEqual(tools["memory_search"].inputSchema["required"], ["query"])

            async def call(**kwargs):
                return (
                    await cli.call_tool(
                        "memory_search", dict(query="导出上限", **kwargs)
                    )
                ).structuredContent

            a = await call()
            self.assertTrue(a["items"])
            self.assertIn("证据齐全", a["next_step"])
            b = await call()
            self.assertFalse(b["items"])
            self.assertIn("无新增", b["next_step"])
            self.assertIn("停止补查", (await call())["next_step"])
            self.assertEqual(
                b["previously_returned_refs"], [i["ref"] for i in a["items"]]
            )
            self.assertEqual((await call(project="outside"))["error"], "DENIED")
            self.assertEqual((await call(limit=11))["error"], "INVALID_ARGUMENT")
            ref = b["previously_returned_refs"][0]
            reread = await cli.call_tool("memory_read", {"ref": ref})
            self.assertEqual(reread.structuredContent["items"][0]["ref"], ref)

    def test_filter_is_session_local_and_keeps_changed_excerpts(self):
        a = ScopedRecall(self.scope)
        d = {"status": "ok", "items": [{"ref": "abc", "text": "不同的证据"}]}
        self.assertEqual(a.delivered("search", d), d)
        self.assertFalse(a.delivered("search", d)["items"])
        self.assertEqual(a.delivered("read", d), d)
        self.assertEqual(ScopedRecall(self.scope).delivered("search", d), d)
        update = {"status": "ok", "items": [{"ref": "abc", "text": "更新后的证据"}]}
        self.assertEqual(a.delivered("search", update), update)

    def test_contained_excerpt_requires_whole_lines_and_same_metadata(self):
        session = ScopedRecall(self.scope)

        def send(text, revision=1):
            item = {"ref": "a", "text": text, "revision": revision}
            result = session.delivered("search", {"status": "ok", "items": [item]})
            return result["items"]

        self.assertTrue(send("旧版\n不得发布\n新版本需审核"))
        self.assertFalse(send("不得发布"))
        self.assertTrue(send("得发布"))
        self.assertTrue(send("不得发布", revision=2))
        self.assertTrue(send("不得发布\n需复核"))

    def test_stop_guidance_recovers_on_new_evidence(self):
        s = ScopedRecall(self.scope)
        section = {"status": "ok", "items": [{"ref": "a", "text": "事实"}]}
        self.assertIn("证据齐全", s.guide("read", section))
        self.assertIn("无新增", s.guide("read", section))
        self.assertIn("停止补查", s.guide("search", {"status": "empty"}))
        self.assertIn("证据齐全", s.guide("search", section))
        self.assertIn("冲突", s.guide("search", section | {"gaps": ["CONFLICT"]}))
        for code in ("SESSION_LIMIT", "DENIED"):
            result = {"status": "error", "error": code}
            self.assertIn("不要重试", s.guide("search", result))

    def test_scoped_hints_preserve_explicit_constraints(self):
        result = {"status": "ok", "items": [{"text": "白杨仓库 1月5日 09:14 已发货"}]}
        for q, hint in [
            ("白杨仓库 1月6日 09:14", "时点"),
            ("白杨仓库 1月5日 09:14", "证据齐全"),
            ("白杨仓库负责人", "负责人"),
            ("杉树运输价格", "对象"),
        ]:
            self.assertIn(hint, ScopedRecall(self.scope).guide("search", result, q))
