"""Synthetic checks for post-ranking protections and evidence visibility."""

import tempfile
import unittest
from datetime import timedelta
from pathlib import Path

from benchmark import SCOPE, corpus
from evidence import clauses, cover, linked, prioritize, window
from memory import query
from snapshot import publish
from test_tiers import Scores
from tiers import TierSession, mark_priority


def section(i, text="默认说明"):
    return {
        "document": str(i),
        "title": "公告",
        "heading": [],
        "text": text,
        "kind": "knowledge",
    }


class SelectionTests(unittest.TestCase):
    def test_prefix_fusion_by_parent_with_different_representatives(self):
        items = [section(i) for i in range(23)]
        hits = [{"source_id": str(i)} for i in range(23)]
        parents = {str(i): (i, "p0") for i in range(23)}
        parents["other"] = parents["15"]
        mark_priority(
            hits, [{"source_id": "other"}, hits[15], hits[0], hits[21]], parents, 10
        )
        self.assertEqual(hits[0]["_priority"], 2)
        prioritize(items, hits, "wide")
        self.assertIn("15", [x["document"] for x in items[:10]])
        self.assertEqual(
            {str(i) for i in range(20)}, {v["document"] for v in items[:20]}
        )
        self.assertEqual(items[21]["document"], "21")

    def test_wide_character_budget_and_recall_seeds(self):
        items = [section(i, "长" * 3000) for i in range(18)]
        hits = [{} for _ in items]
        hits[10]["_priority"] = 2
        hits[15]["_priority"] = 1
        self.assertEqual(window(items, 20), 7)
        prioritize(items, hits, "wide")
        self.assertEqual(items[0]["document"], "0")
        room = prioritize(items, hits, "recall")
        self.assertEqual(room, 0)
        self.assertEqual(
            [r["document"] for r in items[:10]], [*map(str, range(8)), "15", "10"]
        )
        self.assertEqual(len({r["document"] for r in items}), 18)

    def test_coverage_merges_distinct_clauses_without_duplication(self):
        items = [section(i) for i in range(12)]
        items[0] = section(0, "流水线构建失败需要重试")
        items[8] = section(8, "检查生产环境审批权限")
        q = "流水线构建失败怎么办？生产环境审批权限如何检查？"
        self.assertEqual(cover(q, items, "quick", lambda _: [], 2), 1)
        self.assertEqual([v["document"] for v in items[:4]], ["0", "1", "2", "8"])
        self.assertEqual(cover(q, items, "quick", lambda _: [], 2), 0)
        self.assertEqual(len(items), 12)

    def test_no_guess_from_adjacent_text(self):
        self.assertFalse(linked("alpha MR !21", "beta MR !21", True))
        self.assertFalse(
            linked(
                "MR !21 系统检查 deploy-alpha release",
                "MR !22 系统检查 deploy-alpha release",
                True,
            )
        )
        self.assertFalse(
            linked("《甲文档》 alpha delta", "《乙文档》 alpha delta", True)
        )
        self.assertFalse(
            linked("https://docs.example.com/a", "https://docs.example.com/b", True)
        )
        self.assertFalse(linked("alpha delta", "alpha delta", False))
        self.assertTrue(linked("《白杨发布》", "《白杨发布》", False))

    def test_keep_split_action_and_prefer_original_rank_for_equal_support(self):
        q = "白杨派单后谁做最终验收？延期原因如何核对？"
        self.assertIn("派单", clauses(q)[0])
        items = [section(i, "白杨最终验收与延期原因核对") for i in range(15)]
        items[7] = dict(section(7, "白杨派单后检查最终验收"), liquid_rank=14)
        items[13] = dict(section(13, "白杨派单与最终验收"), liquid_rank=8)
        self.assertEqual(cover(q, items, "wide", lambda _: [], 0), 1)
        self.assertEqual(items[3]["document"], "13")

    def test_extra_uses_scored_parent_even_if_another_block_matches(self):
        q = "白杨派单后谁做最终验收？延期原因如何核对？"
        items = [section(i, "检查延期原因，核对日期") for i in range(14)]
        existing = dict(
            section(12, "白杨派单与最终验收"), block="b", blocks=["a", "b"], score=0.3
        )
        items[12] = existing
        extra = dict(section(12, existing["text"]), block="a", blocks=["a", "b"])
        self.assertEqual(cover(q, items, "quick", lambda _: [extra], 2), 1)
        self.assertEqual(items[8], existing)
        self.assertEqual(len(items), 14)

    def test_short_clauses_need_joint_support(self):
        items = [section(i) for i in range(13)]
        items[11] = section(11, "审批记录")
        items[12] = section(12, "审批记录与退款凭据都已归档")
        q = "审批记录？退款凭据？"
        self.assertEqual(cover(q, items, "quick", lambda _: [], 2), 1)
        self.assertEqual(items[3]["document"], "12")
        self.assertEqual(len(items), 13)

    def test_missing_clause_uses_only_complete_evidence_and_free_slots(self):
        items = [section(i, "流水线构建失败需要重试") for i in range(12)]
        q = "流水线构建失败怎么办？生产环境审批权限如何检查？"

        def extra(_):
            return [section(15, "审批权限"), section(16, "检查生产环境审批权限")]

        self.assertEqual(cover(q, items, "recall", extra, 0), 0)
        self.assertEqual(cover(q, items, "recall", extra, 1), 1)
        self.assertEqual(items[8]["document"], "16")
        self.assertNotIn("15", [x["document"] for x in items])
        self.assertEqual(cover(q, items, "recall", extra, 1), 1)
        self.assertEqual(sum(x["document"] == "16" for x in items), 1)


class FollowupTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.db = Path(temp.name) / "memory.sqlite"
        self.snap = corpus(
            {
                "documents": {
                    "before": "《白杨发布》灰度审批人是王一。",
                    "next": "上一条更正，《白杨发布》改由李二负责。",
                    "unrelated": "另一份文件《弹窗文案》正常。",
                }
            }
        )
        for d in self.snap.documents:
            d.kind = "event"
            d.at += timedelta(minutes={"before": 0, "next": 4, "unrelated": 2}[d.id])
        self.scorer = Scores()
        self.session = TierSession()

    async def ask(self, q="灰度审批人"):
        return await query(
            self.db,
            "search",
            SCOPE | {"query": q, "mode": "quick"},
            pools=self.scorer,
            session=self.session,
        )

    async def test_correction_is_readable_and_original_preserved(self):
        publish(self.db, self.snap)
        data = await self.ask()
        self.assertEqual(data["status"], "ok")
        self.assertEqual([x["document"] for x in data["items"][:2]], ["next", "before"])
        self.assertEqual(data["metrics"]["related"], 1)
        first = data["items"][0]
        read = await query(self.db, "read", SCOPE | {"ref": first["ref"]})
        self.assertEqual(read["items"][0]["text"], first["text"])
        self.assertEqual((await self.ask())["items"], data["items"])
        self.assertEqual((await self.ask("当时的灰度审批人"))["metrics"]["related"], 0)
        other = await query(
            self.db,
            "search",
            SCOPE | {"task": "other", "query": "灰度审批人"},
            pools=self.scorer,
        )
        self.assertEqual(other["error"], "DENIED")

    async def test_expired_and_removed_updates_are_not_inferred(self):
        nxt = next(d for d in self.snap.documents if d.id == "next")
        nxt.at += timedelta(days=2)
        publish(self.db, self.snap)
        self.assertEqual((await self.ask())["metrics"]["related"], 0)
        self.snap.documents.remove(nxt)
        self.snap.generation += 1
        publish(self.db, self.snap)
        self.assertNotIn("李二", str(await self.ask()))

    async def test_conditional_feedback_and_message_withdrawal_are_not_revisions(self):
        for doc in self.snap.documents:
            if doc.id == "before":
                doc.blocks[0].text = "MR !41 灰度审批人是王一。"
            elif doc.id == "unrelated":
                doc.blocks[0].text = "刚才的 MR !41 如果有哪里不对，请反馈。"
            else:
                doc.blocks[0].text = "已撤回群消息，重新发送了 MR !41 的评审链接。"
        publish(self.db, self.snap)
        self.assertEqual((await self.ask())["metrics"]["related"], 0)
