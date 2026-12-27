"""Measure parent-level recall. Never count a scorer fallback as a model result."""

import argparse
import asyncio
import json
import random
import tempfile
from collections import Counter
from pathlib import Path

from memory import Search, query
from snapshot import Snapshot, publish
from tiers import MODES, TIERS, TierSession
from workers import ModelPools

SCOPE = {"project": "demo", "task": "regression"}


def corpus(fixture):
    docs = list(fixture["documents"].items())
    random.Random(41).shuffle(docs)
    rows = [
        {
            "id": key,
            "revision": 1,
            "source": "docx",
            "title": "记录",
            "kind": "knowledge",
            "at": "2026-01-10T09:00:00Z",
            "blocks": [{"id": "text", "text": text}],
        }
        for key, text in docs
    ]
    return Snapshot.model_validate_json(
        json.dumps(dict(**SCOPE, generation=1, documents=rows))
    )


async def measure(db, fixture, mode, socket, pools):
    cases = fixture["questions"]
    session = TierSession()
    complete, hits = Counter(), Counter()
    elapsed = total = 0
    for case in cases:
        gold = set(case["gold"])
        assert gold and gold <= fixture["documents"].keys()
        args = SCOPE | {"query": case["query"]}
        if mode != "recall":
            args["mode"] = mode
        response = await query(db, "search", args, socket, pools=pools, session=session)
        selected = (
            response.get("metrics", {}).get("selected_mode") if mode == "auto" else mode
        )
        if mode == "auto" and selected not in TIERS:
            raise RuntimeError((case["id"], response["status"], response.get("gaps")))
        if selected in TIERS:
            expected = "liquid+nemotron" if TIERS[selected].rerank else "liquid"
        else:
            expected = {"fast": "none", "standard": "liquid", "deep": "nemotron"}.get(
                selected
            )
        if response["status"] != "ok" or response["metrics"]["scorer"] != expected:
            raise RuntimeError(
                (
                    case["id"],
                    response["status"],
                    response.get("gaps"),
                    response.get("error"),
                )
            )
        found = [item["document"] for item in response["items"]]
        total += len(gold)
        elapsed += response["metrics"]["elapsed_ms"]
        for k in [3, 6, 10, 20] if mode == "wide" else [3, 6, 10]:
            hits[k] += len(gold.intersection(found[:k]))
            complete[k] += int(gold.issubset(found[:k]))
        print(
            json.dumps(
                {
                    "mode": mode,
                    "case": case["id"],
                    "found": found,
                    "missed": sorted(gold.difference(found)),
                    **response["metrics"],
                }
            ),
            flush=True,
        )
    print(
        json.dumps(
            {
                "mode": mode,
                "complete": complete,
                "questions": len(cases),
                "recalled": hits,
                "total_evidence": total,
                "mean_ms": round(elapsed / len(cases), 1),
            }
        )
    )
    return complete[10] == len(cases)


async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--mode", choices=[*MODES, "fast", "standard", "deep", "all"], default="all"
    )
    parser.add_argument("--socket")
    parser.add_argument("--model-dir")
    opts = parser.parse_args()
    legacy = ["fast", "standard", "deep"]
    modes = [opts.mode]
    if opts.mode == "all":
        modes = (legacy if opts.socket else []) + list(TIERS)
    if not opts.socket and (
        any(m in legacy[1:] for m in modes)
        or (not opts.model_dir and modes != ["fast"])
    ):
        parser.error(
            "Provide --model-dir for tiers, --socket for all models, or use --mode fast"
        )
    assert Search.model_fields["mode"].default == "recall"
    fixture = json.loads(
        Path(__file__).with_name("recall.json").read_text(encoding="utf-8")
    )
    assert len(fixture["documents"]) == 46 and len(fixture["questions"]) == 12
    with tempfile.TemporaryDirectory() as tmp:
        db = Path(tmp) / "memory.sqlite"
        publish(db, corpus(fixture))
        pools = ModelPools(opts.model_dir) if opts.model_dir else None
        try:
            for mode in modes:
                passed = await measure(db, fixture, mode, opts.socket, pools)
                if mode in ("deep", "recall", "auto") and not passed:
                    raise SystemExit(f"Top10 evidence regression in {mode}")
        finally:
            if pools:
                await pools.close()


if __name__ == "__main__":
    asyncio.run(main())
