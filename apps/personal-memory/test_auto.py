"""Small synthetic routing and score reuse checks, with a real SAG2 index."""

import json
import tempfile
import unittest
from pathlib import Path

from benchmark import SCOPE, corpus
from memory import Search, query
from pm import PROGRESS_STEPS
from snapshot import publish
from test_tiers import Scores
from tiers import TierSession, auto_route, split_phrase_supported


class Descending(Scores):
    async def score(self, model, count, query, chunks):
        await super().score(model, count, query, chunks)
        values = iter(1 - i / 300 for i in range(256))
        return [[next(values) for _ in part] for part in chunks], 0


class LateHits(Scores):
    def __init__(self, stable):
        super().__init__()
        self.stable = stable
        self.ids = []

    async def score(self, model, count, query, chunks):
        result = await super().score(model, count, query, chunks)
        if model != "liquid":
            return result
        scores = []
        for chunk in chunks:
            part = []
            for hit in chunk:
                self.ids.append(hit["id"])
                n = len(self.ids)
                part.append(n / 300 if n <= 64 or not self.stable else 0.0)
            scores.append(part)
        return scores, 0


class AutoTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.db = Path(temp.name) / "memory.sqlite"
        self.session = TierSession()
        self.provider = Descending()
        self.events = []

    def prepare(self):
        publish(
            self.db,
            corpus(
                {"documents": {f"d{i}": f"海盐归档核验 清单 {i}" for i in range(270)}}
            ),
        )

    async def ask(self, mode="auto", **updates):
        async def preview(event):
            self.events.append(event["stage"])

        args = (
            SCOPE
            | {"mode": mode, "query": "海盐归档核验", "progressive": True}
            | updates
        )
        return await query(
            self.db,
            "search",
            args,
            pools=self.provider,
            session=self.session,
            progress=preview,
        )

    async def test_early_stop_cache_and_manual_equivalence(self):
        self.prepare()
        self.assertEqual(Search(**SCOPE, query="清单").mode, "recall")
        self.assertEqual(Search(**SCOPE, query="清单", mode="auto").limit, 10)
        first = await self.ask()
        self.assertEqual(first["metrics"]["selected_mode"], "quick")
        self.assertEqual(first["metrics"]["scored_candidates"], 64)
        self.assertEqual(self.events, ["lexical"])
        self.events.clear()
        again = await self.ask()
        self.assertTrue(again["metrics"]["cache_hit"])
        self.assertEqual(again["metrics"]["selected_mode"], "quick")
        self.assertEqual(again["metrics"]["scored_candidates"], 0)
        self.assertEqual(self.events, [])
        plain = await self.ask("quick", progressive=False)
        self.assertEqual(plain["items"], first["items"])
        self.assertEqual(plain["more_refs"], first["more_refs"])
        self.assertEqual(plain["metrics"]["reused_batches"], 16)
        self.assertEqual(self.provider.calls, [("liquid", 8, 64)])

    async def test_near_tie_reranks_once(self):
        self.prepare()
        self.provider = Scores()
        first = await self.ask("quick")
        self.assertEqual(first["status"], "ok")
        data = await self.ask()
        self.assertEqual(data["metrics"]["selected_mode"], "balanced")
        manual = await self.ask("balanced")
        self.assertEqual(data["items"], manual["items"])
        self.assertEqual(self.provider.calls, [("liquid", 8, 64), ("nemotron", 4, 16)])

    async def test_conflict_expands_without_rescoring_prefix(self):
        self.prepare()
        self.provider = Scores()
        args = {"query": "海盐归档核验结果有冲突"}
        result = await self.ask(**args)
        self.assertEqual(result["metrics"]["selected_mode"], "recall")
        self.assertEqual(result["metrics"]["scored_candidates"], 256)
        self.assertEqual(self.events, ["lexical", "d1_64", "d1_full"])
        manual = await self.ask("recall", **args)
        self.assertEqual(manual["items"], result["items"])
        self.assertEqual(manual["metrics"]["reused_batches"], 72)
        self.assertEqual(
            self.provider.calls,
            [("liquid", 8, 64), ("liquid", 8, 192), ("nemotron", 8, 32)],
        )
        uncached = await query(
            self.db, "search", SCOPE | args | {"mode": "auto"}, pools=Scores()
        )
        self.assertEqual(uncached["items"], result["items"])

    async def test_stable_128_checkpoint_and_reuse_on_explicit_recall(self):
        self.prepare()
        self.provider = LateHits(True)
        data = await self.ask()
        m = data["metrics"]
        self.assertEqual((m["checkpoint"], m["scored_candidates"]), (128, 128))
        self.assertEqual(m["selected_mode"], "balanced")
        self.assertEqual(
            self.provider.calls,
            [("liquid", 8, 64), ("liquid", 8, 64), ("nemotron", 4, 16)],
        )
        self.assertEqual(self.events, ["lexical", "d1_64", "d1_full"])
        cached = await self.ask()
        self.assertTrue(cached["metrics"]["cache_hit"])
        self.assertEqual(cached["metrics"]["checkpoint"], 128)
        full = await self.ask("recall")
        self.assertEqual(full["metrics"]["reused_batches"], 32)
        self.assertEqual(
            self.provider.calls[-2:], [("liquid", 8, 128), ("nemotron", 8, 32)]
        )
        self.assertEqual(len(set(self.provider.ids)), 256)
        self.assertEqual(len(self.provider.ids), 256)

    async def test_unstable_ranking_extends_only_the_remaining_batches(self):
        self.prepare()
        self.provider = LateHits(False)
        data = await self.ask()
        self.assertEqual(data["metrics"]["checkpoint"], 256)
        self.assertEqual(self.events, ["lexical", "d1_64", "d1_128", "d1_full"])
        self.assertEqual([PROGRESS_STEPS[s] for s in self.events], [1, 2, 2.5, 3])
        self.assertEqual(
            self.provider.calls,
            [
                ("liquid", 8, 64),
                ("liquid", 8, 64),
                ("liquid", 8, 128),
                ("nemotron", 8, 32),
            ],
        )
        self.assertEqual(len(set(self.provider.ids)), 256)

    def test_parent_evidence_and_exact_context_anchors(self):
        parents = {str(i): i for i in range(10)}
        ranked = [
            {
                "source_id": str(i),
                "title": "公告",
                "content": "杂项",
                "jev_score": 1 - i / 10,
            }
            for i in range(10)
        ]
        items = [{"title": "公告", "text": "其他", "heading": []} for _ in ranked]

        def choose(query="这个 MR 发布条件", resolution="change", anchors=("MR !42",)):
            return auto_route(
                query,
                ranked,
                [0, 1, 2],
                parents,
                resolution,
                10,
                evidence=lambda _: items,
                anchors=anchors,
            )

        items[0]["text"] = "MR !421 发布条件"
        self.assertEqual(choose()[1], "missing_anchor")
        items[0]["text"] = "MR !42 发布条件"
        self.assertEqual(choose()[0], "quick")
        self.assertEqual(
            choose("MR !421 发布条件", "explicit", ())[1], "missing_anchor"
        )
        items[1]["text"] = "审批权限与验证步骤"
        self.assertEqual(
            choose("发布条件怎么查？审批权限与验证步骤呢？", "none", ())[0], "quick"
        )
        self.assertEqual(
            choose("发布条件怎么查？异地备份如何恢复？", "none", ())[1], "weak_coverage"
        )

    def test_fragment_and_partial_agreement_guards(self):
        self.assertTrue(
            split_phrase_supported("能过合入门禁吗", ["门禁须在合入前完成"])
        )
        self.assertFalse(split_phrase_supported("能过合入门禁吗", ["合入", "门禁"]))
        self.assertFalse(split_phrase_supported("能过合入门禁吗", ["合入"]))
        self.assertFalse(split_phrase_supported("合入MR42门禁", ["合入门禁"]))
        parents = {str(i): i for i in range(12)}
        rows = [
            {
                "source_id": str(i),
                "title": "核验",
                "content": "上线审批条件、打包时间和手册",
                "jev_score": 1 / (i + 1),
            }
            for i in range(12)
        ]
        q = "上线审批条件是什么？打包时间怎么查？"
        self.assertEqual(
            auto_route(q, rows, [10, 11, 6], parents, "none", 10),
            ("balanced", "partial_agreement"),
        )
        self.assertEqual(
            auto_route(q, rows, [10, 11, 12], parents, "none", 10)[0], "recall"
        )

    def test_weak_coverage_and_wide_recovery(self):
        parents = {str(i): i for i in range(12)}
        ranked = [
            {
                "source_id": str(i),
                "title": "清单",
                "content": "缓存",
                "jev_score": 1 - i / 12,
            }
            for i in range(12)
        ]

        def choose(expanded):
            return auto_route(
                "灰度", ranked, [0, 1, 2], parents, "none", 10, expanded=expanded
            )

        self.assertEqual(choose(False), ("recall", "weak_coverage"))
        ranked[0]["content"] = "灰度"
        self.assertEqual(choose(True), ("wide", "rank_agreement"))
        self.assertEqual(
            auto_route("灰度", ranked, [0, 1, 2], parents, "unresolved", 10)[0],
            "recall",
        )

    async def test_sparse_hop_no_cross_scope_and_no_cache_on_failure(self):
        fixture = json.loads(Path(__file__).with_name("recall.json").read_text())
        publish(self.db, corpus(fixture))
        q = fixture["questions"][4]
        self.provider = Scores("nemotron")
        denied = await self.ask(task="other")
        self.assertEqual(denied["error"], "DENIED")
        self.assertEqual(self.provider.calls, [])
        fail = await self.ask(query=q["query"])
        self.assertEqual(fail["status"], "partial")
        self.assertEqual(fail["gaps"], ["NEMOTRON_UNAVAILABLE"])
        self.provider.fail = None
        data = await self.ask(query=q["query"])
        self.assertFalse(data["metrics"]["cache_hit"])
        self.assertEqual(data["metrics"]["route_reason"], "sparse_expansion")
        self.assertGreater(data["metrics"]["expanded"], 0)
        self.assertLessEqual(set(q["gold"]), {r["document"] for r in data["items"]})

    async def test_empty_and_partial_never_claim_early_success(self):
        self.prepare()
        empty = await self.ask(query="ZZNOTMATCHED")
        self.assertEqual(empty["status"], "empty")
        self.assertEqual(self.provider.calls, [])
        self.provider = Scores("liquid")
        failed = await self.ask()
        self.assertEqual(failed["status"], "partial")
        self.assertNotIn("selected_mode", failed["metrics"])
        self.assertEqual(failed["gaps"], ["LIQUID_UNAVAILABLE"])
