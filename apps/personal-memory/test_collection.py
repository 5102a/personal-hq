"""Cross-index tests use only synthetic records and isolated snapshots."""

import json
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path
from unittest.mock import patch

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from zleap.sag2 import SQLiteIndex

from collection import Collection
from memory import query
from pm import PROGRESS_STEPS
from snapshot import MemoryErrorCode, Snapshot, publish
from test_tiers import Scores
from tiers import TierSession, scoring_excerpt


def note(key, body, day=1, **fields):
    return {
        "id": key,
        "revision": 1,
        "source": "docx",
        "kind": "knowledge",
        "at": f"2026-01-{day:02}T11:00:00+08:00",
        "title": "项目记录",
        "blocks": [{"id": "text", "text": body}],
        **fields,
    }


class CollectionTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "indexes").mkdir(mode=0o700)
        self.file = self.root / "indexes.json"
        self.entries = []
        self.session = TierSession()
        self.provider = Scores()
        self.scope = {"project": "example", "task": "collection"}

    def shard(self, task, *docs, project="example"):
        snap = Snapshot.model_validate_json(
            json.dumps(
                {"project": project, "task": task, "documents": docs, "generation": 1}
            )
        )
        db = self.root / "indexes" / task / "memory.sqlite"
        publish(db, snap)
        with SQLiteIndex.open(db) as idx:
            self.entries.append(
                {
                    "task": task,
                    "digest": idx.corpus_digest,
                    "documents": len(docs),
                    "passages": idx.total,
                }
            )
        self.file.write_text(json.dumps(self.entries))
        self.file.chmod(0o600)
        return db

    async def ask(self, text, mode="auto", **kwargs):
        return await query(
            self.db,
            "search",
            self.scope | {"query": text, "mode": mode} | kwargs,
            session=self.session,
            pools=self.provider,
        )

    async def test_entity_chain_refs_and_epoch_guard(self):
        self.shard("one", note("a", "蓝鲸导出在 CoralLake 上执行"))
        self.shard("two", note("b", "CoralLake 由 SpringField 维护"))
        db = self.shard("three", note("c", "SpringField 每天在北门值守"))
        self.db = Collection(self.file)
        result = await self.ask("蓝鲸导出")
        self.assertEqual(result["status"], "ok")
        self.assertEqual({x["document"] for x in result["items"]}, {"a", "b", "c"})
        self.assertEqual(result["metrics"]["routes"]["linked"], 2)
        self.assertEqual(result["metrics"]["shards"], 3)
        self.assertTrue((await self.ask("蓝鲸导出"))["metrics"]["cache_hit"])
        self.assertEqual(
            (await self.ask("蓝鲸导出", task="outside"))["error"], "DENIED"
        )
        item = next(i for i in result["items"] if i["document"] == "c")
        read = await query(self.db, "read", self.scope | {"ref": item["ref"]})
        self.assertEqual(read["items"][0]["index_task"], "three")
        db.touch()
        self.assertEqual((await self.ask("蓝鲸导出"))["error"], "SNAPSHOT_CHANGED")

    async def test_version_and_historical_cutoff(self):
        self.shard("archive", note("old", "琴桥旧版出口由东门进入，已废止。"))
        self.shard("active", note("new", "琴桥出口由西门进入。", 7))
        self.db = Collection(self.file)
        recent = await self.ask("琴桥出口当前的位置")
        self.assertEqual(recent["items"][0]["document"], "new")
        self.assertEqual(recent["items"][-1]["temporal_state"], "obsolete")
        for mode in ["fast", "quick", "balanced", "wide", "recall", "auto"]:
            result = await self.ask("截至2026年1月3日，琴桥出口在哪里", mode)
            self.assertEqual([i["document"] for i in result["items"]], ["old"])
            self.assertEqual(result["metrics"]["temporal"], "as_of")
        future = await self.ask(
            "截至2026-01-03 琴桥出口", context_refs=[recent["items"][0]["ref"]]
        )
        self.assertEqual(future["error"], "FUTURE_REFERENCE")
        self.assertEqual(
            (await self.ask("截止2026-02-31 琴桥出口"))["error"], "INVALID_ARGUMENT"
        )

    async def test_compact_observes_scope_and_cutoff(self):
        self.shard("before", note("a", "林荫湖候船区在东侧。"))
        self.shard("after", note("b", "林荫湖候船区最终改用南侧。", 7))
        self.db = Collection(self.file)
        result = await self.ask("截至2026-01-03 林荫湖候船区", "fast", compact=True)
        self.assertEqual([i["index_task"] for i in result["items"]], ["before"])
        self.assertNotIn("南侧", str(result))
        self.assertFalse(result["more_refs"])

    async def test_message_minute_beats_quoted_time_and_keeps_references(self):
        def msg(key, when, text):
            return note(
                key,
                text,
                source="agent",
                kind="event",
                at=f"2026-01-04T{when}:00+08:00",
            )

        self.shard(
            "chat",
            msg("old", "09:11", "园区接驳车按原计划从北门出发。"),
            msg("now", "09:12", "更正，出发地点改为南站。"),
            msg("later", "09:13", "园区接驳车 09:12 的结论已调整，最终改到东站。"),
        )
        self.db = Collection(self.file)
        r = await self.ask("1月4日 09：12 园区接驳车出发地点", "fast", compact=True)
        self.assertEqual(r["items"][0]["document"], "now")
        self.assertNotIn("_dialogue_weight", str(r))
        ref = r["items"][0]["ref"]
        read = await query(self.db, "read", self.scope | {"ref": ref})
        self.assertEqual(read["items"][0]["text"], "更正，出发地点改为南站。")
        latest = await self.ask("1月4日园区接驳车最终从哪出发", "fast", compact=True)
        self.assertEqual(latest["items"][0]["document"], "later")
        self.assertIn("old", [x["document"] for x in latest["items"]])
        earlier = await self.ask(
            "截至2026年1月4日 09:12 园区接驳车", "fast", compact=True
        )
        self.assertNotIn("东站", str(earlier))
        future = await self.ask(
            "截至2026-01-04 09:12 园区接驳车",
            "fast",
            compact=True,
            context_refs=[latest["items"][0]["ref"]],
        )
        self.assertEqual(future["error"], "FUTURE_REFERENCE")

    async def test_report_date_does_not_promote_competing_chat(self):
        self.shard("records", note("report", "园区接驳车复盘，原定北门，实际南门。", 4))
        self.shard(
            "chat",
            note(
                "chat",
                "园区接驳车复盘，临时拟改到东门。",
                4,
                kind="event",
                source="agent",
            ),
        )
        self.db = Collection(self.file)
        doc = await self.ask("1月4日园区接驳车复盘", "fast", compact=True)
        self.assertEqual(doc["items"][0]["document"], "report")
        chat = await self.ask("1月4日 11:00 园区接驳车复盘", "fast", compact=True)
        self.assertEqual(chat["items"][0]["document"], "chat")

    async def test_record_fields_stay_bound_and_cache_respects_date(self):
        def record(key, name, code, day):
            row = note(
                key,
                f"项目名称 {name}\n项目编号 {key}",
                day,
                source="base",
                kind="event",
            )
            row["blocks"] += [
                {"id": "h", "text": "工作安排", "level": 1},
                {"id": "schedule", "text": f"启动迭代 {code}\n负责人 南区"},
            ]
            return row

        self.shard(
            "list", record("a", "蓝鲸配送", "A06", 1), record("b", "白杨送餐", "B81", 2)
        )
        self.db = Collection(self.file)
        q = "白杨送餐的启动迭代"
        first = await self.ask("查一下" + q, "fast", compact=True)
        hit = first["items"][0]
        self.assertIn("白杨送餐", hit["title"])
        self.assertIn("B81", hit["text"])
        self.assertNotIn("A06", hit["text"])
        read = await query(self.db, "read", self.scope | {"ref": hit["ref"]})
        self.assertIn("B81", read["items"][0]["text"])
        follow = await self.ask(
            "启动迭代", "fast", compact=True, context_refs=[hit["ref"]]
        )
        self.assertEqual(follow["items"][0]["document"], "b")
        repeat = await self.ask("帮我搜一下" + q, "fast", compact=True)
        self.assertTrue(repeat["metrics"]["cache_hit"])
        earlier = await self.ask("截至2026-01-01 " + q, "fast", compact=True)
        self.assertFalse(earlier["metrics"]["cache_hit"])
        self.assertNotIn("B81", str(earlier))

    async def test_markdown_table_retains_header_without_another_row(self):
        self.shard("tbl", note("s", "|区域|代码|\n|---|---|\n|北方|111|\n|西南|222|"))
        self.db = Collection(self.file)
        r = await self.ask("西南 222", "fast", compact=True)
        self.assertEqual(r["items"][0]["text"], "|区域|代码|\n|西南|222|")

    async def test_report_title_and_covered_day_have_distinct_answers(self):
        self.shard(
            "news",
            note("a", "覆盖 2026-01-02\n园区收货三箱", title="2026-01-03 日报"),
            note("b", "覆盖 2026-01-03\n园区收货五箱", title="2026-01-04 日报"),
        )
        self.db = Collection(self.file)
        for text, doc in [
            ("1月3日那份日报园区收货", "a"),
            ("覆盖1月3日的日报园区收货", "b"),
        ]:
            r = await self.ask(text, "fast", compact=True)
            self.assertEqual(r["items"][0]["document"], doc)

    async def test_adjacent_correction_across_midnight_is_origin_scoped(self):
        def msg(key, day, when, text, origin="parcel"):
            return note(
                key,
                text,
                kind="event",
                source="agent",
                origin=origin,
                at=f"2026-01-{day:02}T{when}:00+08:00",
            )

        self.shard(
            "chat",
            msg("first", 1, "23:59", "星河仓库配送计划明天发往南站。"),
            msg("next", 2, "00:01", "更正，改为西门。"),
            msg("unrelated", 2, "00:02", "更正，改为三号楼。", "other"),
        )
        self.shard("other", msg("outside", 2, "00:01", "更正，改为码头。"))
        self.db = Collection(self.file)
        r = await self.ask("1月1日23:59 星河仓库配送计划", "fast", compact=True)
        self.assertEqual([i["document"] for i in r["items"]], ["first", "next"])
        r = await self.ask(
            "截至2026-01-01 23:59 星河仓库配送计划", "fast", compact=True
        )
        self.assertEqual([i["document"] for i in r["items"]], ["first"])

    async def test_context_never_borrows_unrelated_conversation(self):
        def event(i, s):
            return note(i, s, kind="event", source="agent")

        self.shard(
            "thread-1",
            event("a", "蓝鲸导出尚未完成，稍后再试"),
            event("b", "这个问题已经解决，请重新打开页面下载文件。"),
        )
        self.shard("thread-2", event("c", "其他人需要在下午两点钟之前提交自己的报告。"))
        self.db = Collection(self.file)
        ref = (await self.ask("蓝鲸导出"))["items"][0]["ref"]
        answer = await self.ask("蓝鲸导出", context_refs=[ref])
        self.assertIn("b", [item["document"] for item in answer["items"]])
        self.assertNotIn("c", [item["document"] for item in answer["items"]])
        self.assertFalse(answer["metrics"]["cache_hit"])

    async def test_superseded_does_not_leak(self):
        self.shard(
            "active",
            note("a", "银杉上限五十", kind="decision"),
            note("b", "银杉上限三十", 2, kind="decision", supersedes="a"),
        )
        self.db = Collection(self.file)
        r = await self.ask("银杉上限")
        self.assertEqual([x["document"] for x in r["items"]], ["b"])
        ref = r["items"][0]["ref"].replace(":b:", ":a:")
        self.assertEqual(
            (await query(self.db, "read", self.scope | {"ref": ref}))["error"],
            "STALE_REFERENCE",
        )

    def test_bad_manifest_and_mixed_scope(self):
        self.shard("a", note("a", "测试"))
        self.shard("b", note("b", "测试"), project="elsewhere")
        with self.assertRaisesRegex(MemoryErrorCode, "INVALID_MANIFEST"):
            Collection(self.file)
        self.file.chmod(0o644)
        with self.assertRaisesRegex(MemoryErrorCode, "PRIVATE_DIRECTORY_REQUIRED"):
            Collection(self.file)

    async def test_mcp_exposes_only_collection_reads(self):
        self.shard("a", note("a", "问路去南门"))
        args = StdioServerParameters(
            command=sys.executable,
            args=[
                "-B",
                str(Path(__file__).with_name("pm.py")),
                "mcp",
                "--collection",
                str(self.file),
            ],
        )
        async with stdio_client(args) as streams, ClientSession(*streams) as client:
            await client.initialize()
            self.assertEqual(
                {t.name for t in (await client.list_tools()).tools},
                {"memory_search", "memory_read"},
            )
            result = await client.call_tool(
                "memory_search", self.scope | {"query": "问路", "mode": "fast"}
            )
            self.assertEqual(result.structuredContent["items"][0]["document"], "a")

    async def test_echo_is_not_an_answer_and_adjacent_section_is_preserved(self):
        text = "绿舟运行日志，导出格式分别是什么？"
        self.shard(
            "dialog",
            note("prompt", "<p>" + text + "</p>", kind="event", source="agent"),
        )
        doc = note("manual", "绿舟运行日志")
        doc["blocks"] = [
            {"id": "intro", "text": "绿舟运行日志有两种模式。"},
            {"id": "heading", "text": "导出", "level": 1},
            {"id": "details", "text": "绿舟日志的导出格式包括两种。"},
        ]
        self.shard("docs", doc)
        self.db = Collection(self.file)
        output = await self.ask(text)
        self.assertEqual({i["document"] for i in output["items"]}, {"manual"})
        self.assertEqual(len(output["items"]), 2)
        self.assertGreater(output["metrics"]["routes"]["adjacent"], 0)

    def test_duplicate_sources_and_digest_mismatch(self):
        self.shard("one", note("same", "版本一"))
        self.shard("two", note("same", "版本二"))
        with self.assertRaisesRegex(MemoryErrorCode, "DUPLICATE_SOURCE"):
            Collection(self.file)
        self.entries[0]["digest"] = "0" * 64
        self.file.write_text(json.dumps(self.entries))
        with self.assertRaisesRegex(ValueError, "digest mismatch"):
            Collection(self.file)

    async def test_replacement_between_preview_and_delivery(self):
        self.shard("one", note("a", "绿舟运行日志"))
        self.db = Collection(self.file)

        async def replace(event):
            self.file.touch()

        result = await query(
            self.db,
            "search",
            self.scope | {"query": "绿舟运行日志", "progressive": True},
            session=self.session,
            pools=self.provider,
            progress=replace,
        )
        self.assertEqual(result["error"], "SNAPSHOT_CHANGED")
        self.assertEqual(self.provider.calls, [])

    async def test_auto_infers_previous_day_and_expires_at_midnight(self):
        self.shard(
            "tasks",
            note("blue", "需求：蓝鲸续费。负责人已确定。", 1, source="base"),
            note("green", "需求：绿舟导入。正在验收。", 2, source="base"),
        )
        self.db = Collection(self.file)
        q = "昨天那个需求有进展吗"
        with patch("memory.relative_day", return_value=date(2026, 1, 2)):
            result = await self.ask(q)
            self.assertEqual(result["metrics"]["resolution"], "inferred")
            self.assertEqual(result["items"][0]["document"], "blue")
            self.assertTrue((await self.ask(q))["metrics"]["cache_hit"])
        with patch("memory.relative_day", return_value=date(2026, 1, 3)):
            result = await self.ask(q)
            self.assertFalse(result["metrics"]["cache_hit"])
            self.assertEqual(result["items"][0]["document"], "green")
        with patch("memory.relative_day", return_value=date(2026, 1, 5)):
            self.assertIn("UNRESOLVED_REFERENCE", (await self.ask(q))["gaps"])

    async def test_previous_plan_multiple_subjects_and_explicit_reference(self):
        self.shard(
            "plans",
            note("first", "方案：蓝鲸扩容。", 1),
            note("other", "方案：赤松替换。", 2),
            note("third", "方案：白鹭迁移。", 2),
        )
        self.db = Collection(self.file)
        q = "之前那个方案定了吗"
        ambiguous = await self.ask(q)
        self.assertEqual(ambiguous["items"], [])
        self.assertEqual(ambiguous["gaps"], ["AMBIGUOUS_REFERENCE"])
        chosen = await self.ask(
            q, context_refs=[self.db.corpus_digest + ":first:@document"]
        )
        self.assertNotIn("AMBIGUOUS_REFERENCE", chosen["gaps"])
        self.assertEqual(chosen["metrics"]["anchor_count"], 1)
        unique = await self.ask("截至2026-01-01，之前那个方案定了吗")
        self.assertEqual([r["document"] for r in unique["items"]], ["first"])

    async def test_scoped_context_overrides_unrelated_newer_plan(self):
        self.shard(
            "notes",
            note("a", "会议记录见《绿舟续费方案》。", 1, kind="event", source="agent"),
            note("b", "绿舟续费方案通过。", 1, title="绿舟续费方案"),
            note("c", "方案：赤松扩容。", 2),
        )
        self.db = Collection(self.file)
        result = await self.ask(
            "之前那个方案",
            mode="fast",
            context_refs=[self.db.corpus_digest + ":a:@document"],
        )
        self.assertEqual(result["metrics"]["resolution"], "inferred")
        self.assertIn(result["items"][0]["document"], {"a", "b"})

    async def test_cross_source_four_edges_and_cutoff(self):
        self.shard("base", note("start", "OPS-123 参见《青松发布指引》", source="base"))
        self.shard("docs", note("doc", "讨论编号为 任务#425。", title="青松发布指引"))
        self.shard(
            "history",
            note(
                "chat",
                "任务#425 决定采用工单#998 的操作。",
                2,
                kind="event",
                source="agent",
            ),
        )
        self.shard("results", note("end", "工单#998 已在北区执行。", 3, source="base"))
        self.db = Collection(self.file)
        result = await self.ask("OPS-123 的决策过程与执行结果")
        self.assertEqual(result["metrics"]["routes"]["hops"], 4)
        self.assertEqual(
            {r["document"] for r in result["items"]}, {"start", "doc", "chat", "end"}
        )
        history = await self.ask("截至2026-01-02，OPS-123 的决策过程与执行结果")
        self.assertEqual(history["metrics"]["routes"]["hops"], 3)
        self.assertNotIn("end", [r["document"] for r in history["items"]])

    async def test_concept_matches_different_words_and_preserves_evidence(self):
        self.shard(
            "manual",
            note("guide", "CI/CD 的 rollback 操作须由值班同学确认。"),
            note("other", "CI/CD 分支示例。"),
        )
        self.db = Collection(self.file)
        result = await self.ask("流水线如何恢复上一版", mode="fast")
        self.assertEqual(result["metrics"]["routes"]["semantic"], 1)
        self.assertEqual(result["items"][0]["document"], "guide")
        self.assertIn("rollback", result["items"][0]["text"])
        self.assertEqual((await self.ask("零相关性斑马", mode="fast"))["items"], [])

    async def test_adaptive_budget_and_fixed_scoring_do_not_share_excerpts(self):
        class Ranked(Scores):
            async def score(self, model, count, query, chunks):
                await super().score(model, count, query, chunks)
                self.max_length = max(
                    len(row["content"]) for chunk in chunks for row in chunk
                )
                return [
                    [1 / (i * 4 + j + 1) for j in range(len(chunk))]
                    for i, chunk in enumerate(chunks)
                ], 0

        self.provider = Ranked()
        self.shard(
            "handbook",
            *(note(f"a{i}", "文字" * 180 + "北港转运签收" + str(i)) for i in range(90)),
        )
        self.db = Collection(self.file)
        result = await self.ask("北港转运签收")
        self.assertEqual(result["metrics"]["checkpoint"], 32)
        self.assertEqual(self.provider.calls, [("liquid", 8, 32)])
        self.assertLessEqual(self.provider.max_length, 192)
        self.assertIn(
            "北港转运签收", scoring_excerpt(result["items"][0]["text"], {"北港"})
        )
        self.assertGreater(len(result["items"][0]["text"]), 192)
        fixed = await self.ask("北港转运签收", mode="quick")
        self.assertEqual(fixed["metrics"]["reused_batches"], 0)
        self.assertEqual(self.provider.calls[-1], ("liquid", 8, 64))
        self.assertGreater(self.provider.max_length, 192)
        steps = []

        async def receive(event):
            steps.append(PROGRESS_STEPS[event["stage"]])

        uncertain = await query(
            self.db,
            "search",
            self.scope
            | {"mode": "auto", "query": "北港转运签收是否有冲突", "progressive": True},
            session=self.session,
            pools=self.provider,
            progress=receive,
        )
        self.assertEqual(steps, [1, 1.5, 3])
        self.assertGreaterEqual(uncertain["metrics"]["checkpoint"], 64)
        self.assertEqual(uncertain["metrics"]["scorer"], "liquid+nemotron")

    async def test_inference_keeps_witness_despite_competing_titles(self):
        self.shard(
            "tasks", note("original", "需求「雾松航线」由码头承接。", 1, source="base")
        )
        self.shard(
            "manual",
            *(note(f"m{i}", "雾松航线 " * 12, 2, title="雾松航线") for i in range(80)),
        )
        self.db = Collection(self.file)
        with patch("memory.relative_day", return_value=date(2026, 1, 2)):
            for mode in ("fast", "auto"):
                result = await self.ask("昨天那个需求交给谁了", mode=mode)
                self.assertIn("original", [r["document"] for r in result["items"]])

    async def test_citation_in_late_section_and_ambiguous_backlinks(self):
        entry = note("guide", "入口说明", title="绿港航行手册")
        entry["blocks"] += [
            {"id": "chapter", "text": "附录", "level": 1},
            {"id": "route", "text": "见《码头灯号规约》。"},
        ]
        self.shard(
            "refs", *(note(f"r{i}", "转发《绿港航行手册》。") for i in range(20))
        )
        self.shard(
            "links",
            entry,
            note("next", "必须按《灯号执行细则》办理。", title="码头灯号规约"),
            note("end", "红色暂停通航。", title="灯号执行细则"),
        )
        self.db = Collection(self.file)
        for mode in ("fast", "auto"):
            result = await self.ask("查《绿港航行手册》关联的灯号要求", mode=mode)
            self.assertGreaterEqual(result["metrics"]["routes"]["hops"], 3)
            evidence = {(r["document"], r["block"]) for r in result["items"]}
            self.assertTrue(
                {("guide", "route"), ("next", "text"), ("end", "text")} <= evidence
            )

    async def test_high_fanout_cannot_consume_every_hop(self):
        self.shard(
            "directory",
            note(
                "entry",
                "请见《白杨仓储细则》。附单 OPS-202、OPS-203。",
                title="白杨仓储说明",
            ),
        )
        self.shard(
            "rules",
            note("rule", "末班车时间见《渡口交接规范》。", title="白杨仓储细则"),
            note("terminal", "周末末班车九点半。", title="渡口交接规范"),
        )
        self.shard(
            "tickets",
            *(
                note(f"x{i}", "OPS-202 和 OPS-203 进展记录。", source="base")
                for i in range(10)
            ),
        )
        self.db = Collection(self.file)
        result = await self.ask(
            "《白杨仓储说明》引用的交接规范如何安排末班车？", mode="fast"
        )
        self.assertGreaterEqual(result["metrics"]["routes"]["hops"], 3)
        self.assertTrue(
            {"entry", "rule", "terminal"} <= {r["document"] for r in result["items"]}
        )
