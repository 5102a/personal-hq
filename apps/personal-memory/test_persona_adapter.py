"""Isolated fixtures for the read-only Persona source."""

import asyncio
import json
import tempfile
import unittest
from pathlib import Path

from zleap.sag2 import SQLiteIndex

from persona_adapter import Source, serve
from snapshot import MemoryErrorCode, Snapshot, publish


def fixture(root, revision=1):
    root.mkdir(exist_ok=True, mode=0o700)
    (root / "indexes").mkdir(exist_ok=True, mode=0o700)
    db = root / "indexes" / "pilot" / "memory.sqlite"
    docs, cards = [], {}

    def add(key, text, kind, layer, subjects, category="fact", **kwargs):
        docs.append(
            dict(
                id=key,
                title=subjects[0],
                revision=revision,
                source="docx",
                at="2025-12-01T00:00:00Z" if key == "old" else "2026-01-01T00:00:00Z",
                kind=kind,
                layer=layer,
                blocks=[{"id": "main", "text": text}],
                **kwargs,
            )
        )
        cards[key] = {
            "revision": revision,
            "subjects": subjects,
            "layer": category,
            "domain": "general" if layer == "global" else "work",
            "standing": layer == "global",
        }

    add(
        "style",
        "P1_STYLE 先给结论，再列证据。",
        "rule",
        "global",
        ["回复偏好"],
        "interaction_rule",
    )
    add(
        "old",
        "P1_OLD 白杨导出器限额曾为 500 条。",
        "decision",
        "project",
        ["白杨导出器"],
    )
    add(
        "cap",
        f"P1_CAP{revision} 白杨导出器当前限额为 {revision * 200} 条。",
        "decision",
        "project",
        ["白杨导出器", "PineAtlas"],
        supersedes="old",
    )
    add(
        "plan",
        "P1_PLAN 白杨导出器发布前先核对批次。",
        "rule",
        "project",
        ["白杨导出器", "PineAtlas"],
        "domain_principle",
    )
    add(
        "handoff",
        "P1_NEXT 白杨导出器待复验，下一步检查批号。",
        "handoff",
        "task",
        ["白杨导出器", "PineAtlas"],
    )
    add(
        "fact",
        "P1_FACT 雪松看板备份保留 18 天。",
        "knowledge",
        "knowledge",
        ["雪松看板", "SnowPanel"],
    )
    add(
        "private", "P1_PRIVATE 未共享的记录。", "knowledge", "knowledge", ["白杨导出器"]
    )
    del cards["private"]
    snap = Snapshot.model_validate_json(
        json.dumps(
            {
                "project": "demo",
                "task": "pilot",
                "generation": revision,
                "documents": docs,
            }
        )
    )
    publish(db, snap)
    with SQLiteIndex.open(db) as idx:
        manifest = [
            {
                "task": "pilot",
                "digest": idx.corpus_digest,
                "documents": len(docs),
                "passages": idx.total,
            }
        ]
    for name, content in [
        ("indexes.json", manifest),
        ("persona.json", {"project": "demo", "entries": cards}),
    ]:
        f = root / (name + ".new")
        f.write_text(json.dumps(content))
        f.chmod(0o600)
        f.replace(root / name)


class PersonaTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        fixture(self.root)

    async def test_pages_and_scope(self):
        s = Source(self.root)
        first = await s.page({"limit": 2})
        self.assertTrue(first["entries"][0]["standing"])
        second = await s.page({"limit": 10, "after": first["after"]})
        self.assertFalse(second["has_more"])
        self.assertEqual(
            {r["id"] for r in first["entries"] + second["entries"]},
            {"pm:style", "pm:cap", "pm:plan", "pm:handoff", "pm:fact"},
        )
        self.assertFalse(
            (await s.page({"limit": 10, "projects": ["elsewhere"]}))["entries"]
        )
        found = await s.page(
            {
                "query": "白杨导出器发布前核对什么",
                "limit": 10,
                "layers": ["domain_principle"],
            }
        )
        self.assertEqual([r["id"] for r in found["entries"]], ["pm:plan"])
        fixture(self.root, 2)
        with self.assertRaises(MemoryErrorCode):
            await s.page({"limit": 10})
        with self.assertRaises(ValueError):
            await Source(self.root).page({"limit": 10, "after": first["after"]})

    async def test_share_revision_and_revocation(self):
        path = self.root / "persona.json"
        share = json.loads(path.read_bytes())
        cursor = (await Source(self.root).page({"limit": 1}))["after"]
        share["entries"]["cap"]["revision"] = 999
        path.write_text(json.dumps(share))
        source = Source(self.root)
        self.assertNotIn("pm:cap", str(await source.page({"limit": 10})))
        with self.assertRaises(ValueError):
            await source.page({"limit": 10, "after": cursor})
        share["entries"]["plan"]["standing"] = True
        path.write_text(json.dumps(share))
        with self.assertRaises(ValueError):
            Source(self.root)
        share["project"] = "unrelated"
        path.write_text(json.dumps(share))
        with self.assertRaises(MemoryErrorCode):
            Source(self.root)
        path.chmod(0o644)
        with self.assertRaisesRegex(MemoryErrorCode, "PRIVATE_DIRECTORY_REQUIRED"):
            Source(self.root)

    async def test_rpc(self):
        server = asyncio.create_task(serve(self.root))
        try:
            for _ in range(100):
                if (self.root / "persona.sock").exists():
                    break
                await asyncio.sleep(0.02)
            rd, wr = await asyncio.open_unix_connection(self.root / "persona.sock")

            async def call(method, **params):
                wr.write(
                    (
                        json.dumps({"id": "q", "method": method, "params": params})
                        + "\n"
                    ).encode()
                )
                await wr.drain()
                return json.loads(await asyncio.wait_for(rd.readline(), 3))

            self.assertEqual(
                (await call("memory.entries", limit=10))["error"]["code"],
                "not_initialized",
            )
            self.assertIn("result", await call("initialize", protocol=1))
            self.assertIn("error", await call("memory.write"))
            self.assertIn(
                "error", await call("memory.entries", contribution="other", limit=10)
            )
            self.assertIn("result", await call("memory.entries", limit=10))
            fixture(self.root, 2)
            self.assertEqual(
                json.loads(await asyncio.wait_for(rd.readline(), 4))["event"],
                "memory.changed",
            )
            page = await call("memory.entries", limit=10)
            self.assertIn("P1_CAP2", str(page))
            self.assertNotIn("P1_CAP1", str(page))
            (self.root / "persona.json").unlink()
            self.assertEqual(
                json.loads(await asyncio.wait_for(rd.readline(), 4))["event"],
                "memory.changed",
            )
            self.assertEqual(
                (await call("memory.entries", limit=10))["result"]["entries"], []
            )
            wr.close()
            await wr.wait_closed()
        finally:
            server.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await server
