"""Isolated synthetic smoke tests across CLI, MCP and the shared selector."""

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from compact import coverage
from memory import query
from snapshot import Document, Snapshot, publish
from test_collection import note
from test_tiers import Scores
from tiers import TierSession

ROOT = Path(__file__).resolve().parent
CLI = [sys.executable, "-B", str(ROOT / "pm.py")]
SCOPE = {"project": "demo", "task": "release-17"}


class StandaloneTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name) / "data"
        self.db = self.home / "memory.sqlite"

    def cli(self, *args, stdin=None, success=True):
        p = subprocess.run(
            [*CLI, *args, "--home", str(self.home)],
            cwd=self.home.parent,
            text=True,
            input=stdin or "",
            capture_output=True,
            check=False,
            timeout=50,
        )
        self.assertEqual(p.returncode, 0 if success else 1, p.stderr)
        return json.loads(p.stdout)

    def test_skill_demo_and_pending(self):
        skill = subprocess.check_output([*CLI, "skill"], cwd=self.home.parent)
        self.assertEqual(skill, (ROOT / "skill/personal-memory/SKILL.md").read_bytes())
        self.cli("demo")
        self.assertEqual(self.cli("demo", success=False)["error"], "HOME_EXISTS")
        flags = ["--project", "demo", "--task", "release-17"]
        pending = self.cli(
            "remember",
            "样本未开放",
            *flags,
            "--origin",
            "fixture",
            "--category",
            "decision",
            "--topic",
            "availability",
        )
        self.assertEqual(pending["status"], "ok")
        self.assertEqual(pending["state"], "pending")
        self.assertEqual(
            self.cli("pending", *flags)["items"][0]["candidate"], pending["candidate"]
        )
        self.assertNotIn("样本未开放", str(self.cli("decisions", *flags)))

    async def test_cli_json_and_mcp_agree(self):
        self.cli("demo")
        q = "白杨导出器单次上限是多少？"
        args = SCOPE | {"query": q, "mode": "fast", "compact": True, "limit": 1}
        flags = ["--project", "demo", "--task", "release-17"]
        result = self.cli(
            "search", q, *flags, "--mode", "fast", "--compact", "--limit", "1"
        )
        self.assertEqual(result["items"][0]["document"], "new-cap")
        self.assertNotIn("old-cap", str(result))
        self.assertEqual(
            result["items"], self.cli("search", stdin=json.dumps(args))["items"]
        )
        params = StdioServerParameters(
            command=CLI[0], args=[*CLI[1:], "mcp", "--home", str(self.home)]
        )
        async with stdio_client(params) as streams, ClientSession(*streams) as client:
            await client.initialize()
            r = await client.call_tool("memory_search", args)
            self.assertEqual(r.structuredContent["items"], result["items"])
            denied = await client.call_tool(
                "memory_search", args | {"project": "other"}
            )
            self.assertEqual(denied.structuredContent["error"], "DENIED")
            ref = result["items"][0]["ref"]
            read = await client.call_tool("memory_read", SCOPE | {"ref": ref})
            self.assertEqual(
                read.structuredContent["items"], self.cli("read", ref, *flags)["items"]
            )

    def test_coverage_needs_unambiguous_date(self):
        for prefix in ("覆盖范围：", "覆盖时间: ", "覆盖区间 ", "覆盖 "):
            doc = Document.model_validate_json(
                json.dumps(note("d", prefix + "2026-02-28 00:00 至 24:00"))
            )
            self.assertEqual(coverage(doc).isoformat(), "2026-02-28")
        for text in (
            "2026-06-19 日报",
            "覆盖 2026-02-30",
            "覆盖 2026-06-17 至 2026-06-18",
            "覆盖时间：2026-03-10\n覆盖范围：2026-03-12",
        ):
            self.assertIsNone(
                coverage(Document.model_validate_json(json.dumps(note("d", text))))
            )

    async def test_coverage_ranking_versions_budget_and_refs(self):
        docs = []
        for i in range(12):
            doc = note(f"notice{i}", f"覆盖区间：2026-06-{i + 1:02} 00:00–24:00")
            doc["title"] = f"2026-06-{i + 2:02} 日报"
            doc["blocks"] += [
                {"id": "heading", "level": 1, "text": "说明"},
                {"id": "old", "text": "旧结论：松柏温室待复验。"},
                {
                    "id": "new",
                    "text": f"最新结论：松柏温室改用 lab_id 字段，复验通过，第 {i + 1} 批。",
                },
                {"id": "other", "text": "不相关附注" * 200},
            ]
            docs.append(doc)
        snap = Snapshot.model_validate_json(
            json.dumps(SCOPE | {"documents": docs, "generation": 1})
        )
        publish(self.db, snap)
        args = SCOPE | {
            "query": "6月5日松柏温室最终改用哪个字段 lab_id？",
            "mode": "fast",
            "compact": True,
            "limit": 10,
        }
        result = await query(self.db, "search", args)
        row = result["items"][0]
        self.assertEqual(row["coverage_date"], "2026-06-05")
        self.assertIn("旧结论", row["text"])
        self.assertIn("lab_id", row["text"])
        self.assertNotIn("不相关附注", row["text"])
        self.assertGreater(result["metrics"]["budget_chars"], 1290)
        self.assertLessEqual(
            result["metrics"]["excerpt_chars"], result["metrics"]["budget_chars"]
        )
        reread = await query(self.db, "read", SCOPE | {"ref": row["ref"]})
        self.assertIn("不相关附注", reread["items"][0]["text"])

    async def test_no_full_preview_or_cross_format_cache_hit(self):
        snap = Snapshot.model_validate_json((ROOT / "demo.json").read_bytes())
        publish(self.db, snap)
        args = SCOPE | {"query": "导出器单次上限", "mode": "quick"}
        shared = {"session": TierSession(), "pools": Scores()}
        full = await query(self.db, "search", args, **shared)
        self.assertNotIn("excerpt_chars", full["metrics"])
        args.update(compact=True, progressive=True)
        first = await query(self.db, "search", args, progress=self.fail, **shared)
        cached = await query(self.db, "search", args, **shared)
        self.assertFalse(first["metrics"]["cache_hit"])
        self.assertTrue(cached["metrics"]["cache_hit"])
        self.assertEqual(first["items"], cached["items"])
        self.assertEqual(
            first["metrics"]["excerpt_chars"], cached["metrics"]["excerpt_chars"]
        )
