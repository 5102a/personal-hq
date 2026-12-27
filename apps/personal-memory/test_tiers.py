"""Synthetic fixtures for parent selection, bounded fan-out and degradation."""

import json
import tempfile
import unittest
from pathlib import Path

from benchmark import SCOPE, corpus
from memory import Search, query
from snapshot import publish
from tiers import TierSession, fuse
from workers import pack_liquid


class Scores:
    def __init__(self, fail=None):
        self.fail = fail
        self.calls = []

    async def score(self, model, count, query, chunks):
        ids = [row["id"] for part in chunks for row in part]
        assert all(0 < len(part) <= 4 for part in chunks)
        self.calls.append((model, count, len(ids)))
        if model == self.fail:
            return [[float("nan") for row in part] for part in chunks], 0
        return [[0.5 for row in part] for part in chunks], 0


class TierTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.db = Path(temp.name) / "memory.sqlite"

    def test_fusion_preserves_tie_order(self):
        rows = [{"id": n} for n in range(3)]
        fused = fuse(rows, [0.1, 0.8, 0.9])
        self.assertEqual([x["id"] for x in fused], [0, 2, 1])
        self.assertEqual(fused[1]["nemotron_rank"], 1)
        self.assertAlmostEqual(fused[0]["rrf"], 1 / 11 + 1 / 13)

    def test_unrecognized_runtime_keeps_its_original_scorer(self):
        self.assertEqual(pack_liquid(object()), 0)

    async def test_defaults_and_real_index(self):
        self.assertEqual(Search(**SCOPE, query="demo", mode="wide", limit=10).limit, 10)
        publish(
            self.db,
            corpus({"documents": {f"d{i}": f"批次签收记录 {i}" for i in range(260)}}),
        )
        for mode, k, second, limit in [
            ("quick", 64, 0, 10),
            ("balanced", 64, 16, 10),
            ("wide", 256, 0, 20),
            ("recall", 256, 32, 10),
        ]:
            provider = Scores()
            args = SCOPE | {"query": "批次签收记录"}
            if mode != "recall":
                args["mode"] = mode
            data = await query(self.db, "search", args, pools=provider)
            self.assertEqual(data["status"], "ok")
            self.assertEqual(data["metrics"]["mode"], mode)
            calls = [("liquid", 8, k)]
            if second:
                calls.append(("nemotron", second // 4, second))
            self.assertEqual(provider.calls, calls)
            self.assertEqual(len(data["items"]), limit)
            self.assertEqual(len(data["more_refs"]), k - limit)
            self.assertEqual(data["items"][0]["liquid_rank"], 1)
            self.assertEqual("rrf" in data["items"][0], bool(second))

    async def test_sparse_multi_hop_and_failure(self):
        fixture = json.loads(Path(__file__).with_name("recall.json").read_text())
        publish(self.db, corpus(fixture))
        case = next(c for c in fixture["questions"] if c["id"] == "q5")
        for fail in ("liquid", "nemotron", None):
            data = await query(
                self.db, "search", SCOPE | {"query": case["query"]}, pools=Scores(fail)
            )
            self.assertEqual(data["status"], "partial" if fail else "ok")
            self.assertEqual(
                data["gaps"], [fail.upper() + "_UNAVAILABLE"] if fail else []
            )
            self.assertGreater(data["metrics"]["expanded"], 0)
            self.assertTrue(set(case["gold"]) <= {i["document"] for i in data["items"]})
            self.assertEqual("liquid_rank" in data["items"][0], fail != "liquid")
            self.assertEqual("rrf" in data["items"][0], fail is None)

    async def test_one_representative_per_parent_and_missing_runtime(self):
        snapshot = corpus({"documents": {"a": "演练批次检索", "b": "演练批次归档"}})
        blocks = snapshot.documents[0].blocks
        blocks.append(blocks[0].model_copy(update={"id": "next"}))
        publish(self.db, snapshot)
        provider = Scores()
        args = SCOPE | {"query": "演练批次", "mode": "balanced", "limit": 1}
        data = await query(self.db, "search", args, pools=provider)
        self.assertEqual(provider.calls, [("liquid", 8, 3), ("nemotron", 4, 2)])
        self.assertEqual(len(data["more_refs"]), 1)
        fallback = await query(self.db, "search", args)
        self.assertEqual(fallback["gaps"], ["NO_LOCAL_SCORER"])
        self.assertEqual(fallback["status"], "partial")
        self.assertEqual(fallback["metrics"]["sections"], 2)
        denied = await query(self.db, "search", args | {"model_dir": "demo"})
        self.assertEqual(denied["error"], "INVALID_ARGUMENT")

    async def test_session_reuse_keeps_all_candidates_and_ranks(self):
        publish(
            self.db,
            corpus({"documents": {f"item-{i}": f"清单第 {i} 行" for i in range(260)}}),
        )
        session, scores = TierSession(), Scores()
        for mode, new_batches, reused in [
            ("quick", 16, 0),
            ("balanced", 4, 16),
            ("wide", 48, 16),
            ("recall", 8, 64),
        ]:
            args = SCOPE | {"query": "清单", "mode": mode}
            original = await query(self.db, "search", args, pools=Scores())
            result = await query(self.db, "search", args, pools=scores, session=session)
            self.assertEqual(result["status"], "ok")
            for field in ("items", "more_refs"):
                self.assertEqual(result[field], original[field])
            metrics = result["metrics"]
            self.assertEqual(metrics["batches"], new_batches)
            self.assertEqual(metrics["reused_batches"], reused)
            self.assertEqual("index_build_ms" in metrics, mode == "quick")
        self.assertEqual(
            scores.calls,
            [
                ("liquid", 8, 64),
                ("nemotron", 4, 16),
                ("liquid", 8, 192),
                ("nemotron", 8, 32),
            ],
        )

    async def test_session_isolation_and_invalidation(self):
        session, scores = TierSession(), Scores("liquid")
        snap = corpus({"documents": {"d": "清单复验原文"}})
        publish(self.db, snap)

        async def ask(**updates):
            args = SCOPE | {"query": "清单", "mode": "quick"} | updates
            return await query(self.db, "search", args, pools=scores, session=session)

        self.assertEqual((await ask())["status"], "partial")
        scores.fail = None
        self.assertEqual((await ask())["metrics"]["reused_batches"], 0)
        self.assertEqual((await ask(mode="balanced"))["metrics"]["reused_batches"], 1)
        self.assertEqual((await ask(task="other"))["error"], "DENIED")
        self.assertEqual((await ask(query="清单复验"))["metrics"]["reused_batches"], 0)
        self.assertEqual((await ask())["metrics"]["reused_batches"], 0)
        scores.epoch = 1
        self.assertEqual((await ask())["metrics"]["reused_batches"], 0)
        ref = (await ask())["items"][0]["ref"]
        snap.generation += 1
        snap.documents[0].revision += 1
        snap.documents[0].blocks[0].text = "清单已更新"
        publish(self.db, snap)
        latest = await ask()
        self.assertEqual(latest["items"][0]["text"], "清单已更新")
        self.assertEqual(latest["metrics"]["reused_batches"], 0)
        self.assertIn("index_build_ms", latest["metrics"])
        self.assertEqual(
            (await query(self.db, "read", SCOPE | {"ref": ref}, session=session))[
                "error"
            ],
            "STALE_REFERENCE",
        )

    async def test_sparse_expansion_does_not_reuse_a_changed_batch(self):
        fixture = json.loads(Path(__file__).with_name("recall.json").read_text())
        publish(self.db, corpus(fixture))
        question = next(c["query"] for c in fixture["questions"] if c["id"] == "q5")
        session, scores = TierSession(), Scores()
        for mode in ("quick", "recall"):
            args = SCOPE | {"query": question, "mode": mode}
            old = await query(self.db, "search", args, pools=Scores())
            new = await query(self.db, "search", args, pools=scores, session=session)
            self.assertEqual(new["status"], "ok")
            self.assertEqual(new["items"], old["items"])
            self.assertEqual(new["metrics"]["reused_batches"], 0)
        self.assertGreater(new["metrics"]["expanded"], 0)
