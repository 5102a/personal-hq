"""Offline comparison for one Watchdog observation pair. No dispatch or writes."""
import argparse
import hashlib
import json
import math
from pathlib import Path


QUESTIONS = {
    "advanced": "与先前相比，已完成具体目标步骤或增加了已验证成果，即使尚未全部完成。",
    "noise": "没有目标相关变化，仅重复等待、刷新时间或换了说法。",
    "blocked": "存在明确外部阻塞（如需要审批）、矛盾或两次观察不可比。仅排队或未完成不算。",
}
CAUSE = "旧问题与新问题有相同具体根因，仅症状相似或同一任务不足以认定同因。"


def require(condition):
    if not condition:
        raise ValueError("invalid evidence")


def label(value):
    return isinstance(value, str) and bool(value.strip())


def integer(value):
    return type(value) is int and value >= 0


def number(value):
    return type(value) in (int, float) and math.isfinite(value) and value >= 0


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, allow_nan=False).encode()).hexdigest()


def prepare(data):
    for key in ("task", "version"):
        require(label(data[key]))
    before, after = data["previous"], data["current"]
    reminder = data.get("reminder")
    for row in [before, after] + ([] if reminder is None else [reminder]):
        require(all(row[k] == data[k] for k in ("task", "version")) and integer(row["minute"]))
    require(type(data["fault"]) is bool and type(data["waiting"]) is bool)
    if data["fault"] or data["waiting"]:
        if data["fault"] and data["waiting"]:
            return "review", None
        return ("fault" if data["fault"] else "waiting"), None
    require(integer(data["stalled_checks"]))
    if after["minute"] - before["minute"] < 30:
        return "not_due", None
    for key in ("artifact", "tests", "receipt"):
        require(label(before[key]) and label(after[key]))
    if any(before[k] != after[k] for k in ("artifact", "tests")):
        return "local_check", None
    if before["receipt"] == after["receipt"]:
        return "unchanged", None

    questions = dict(QUESTIONS)
    fields = ["goal", "before", "after"]
    if reminder is not None:
        require(reminder["minute"] <= after["minute"])
        require(label(reminder["issue"]) and label(data["issue"]))
        if (data["stalled_checks"] >= 1 and after["minute"] - reminder["minute"] < 30
                and reminder["issue"] != data["issue"]):
            questions["same"] = CAUSE
            fields.extend(["prior_issue", "new_issue"])
    evidence = data["export"]
    require(evidence["approved"] is True and evidence["source"] in ("synthetic", "redacted"))
    require(all(label(evidence[k]) for k in fields))
    state = json.dumps({k: evidence[k].strip() for k in fields}, ensure_ascii=False)
    require(len(state) <= 1200 and evidence["before"].strip() != evidence["after"].strip())
    prompts = [{"id": k, "proposition": v} for k, v in questions.items()]
    key = digest([data, prompts, state])
    item = {"id": "hq" + key[:28], "state": state, "questions": prompts}
    return "pending", {"id": key, "tool": "decision_batch",
                       "arguments": {"items": [item], "parallelism": 1}}


def replay(request, receipts):
    require(type(receipts) is list and len(receipts) == 1)
    record = receipts[0]
    require(digest(record["request"]) == digest(request))
    expected = request["arguments"]["items"][0]
    reply = record["reply"]
    require(reply["isError"] is False)
    batch = reply["structuredContent"]
    require(batch["needs_review"] is False and integer(batch["calls"]) and batch["calls"] == 1)
    require(integer(batch["elapsed_ms"]) and number(batch["cost_usd"])
            and number(batch["known_cost_usd"]) and batch["known_cost_usd"] == batch["cost_usd"])
    require(type(batch["items"]) is list)
    item, = batch["items"]
    require(item["id"] == expected["id"] and item["status"] == "ok"
            and item["advice"] == "assist" and item["needs_review"] is False)
    require(type(item["receipts"]) is list and type(item["results"]) is list)
    call, = item["receipts"]
    require(call["status"] == "ok" and integer(call["wave"]) and call["wave"] == 1
            and call.get("http_status", 200) == 200 and integer(call["elapsed_ms"])
            and number(call["cost_usd"]) and call["cost_usd"] == batch["cost_usd"])
    answers = {}
    models = set()
    for result in item["results"]:
        require(result["status"] == "ok" and result["needs_review"] is False
                and integer(result["wave"]) and result["wave"] == 1 and label(result["model"]))
        models.add(result["model"])
        p, confidence = result["p_yes"], result["confidence"]
        require(number(p) and p <= 1 and number(confidence) and 0.8 <= confidence <= 1
                and math.isclose(confidence, max(p, 1-p), abs_tol=1e-6)
                and result["answer"] is (p > 0.5) and result["id"] not in answers)
        answers[result["id"]] = result["answer"]
    require(len(models) == 1 and answers.keys() == {q["id"] for q in expected["questions"]})
    require(not answers["blocked"] and answers["advanced"] != answers["noise"])
    if answers["advanced"]:
        return "progress", None
    cause = None
    if "same" in answers:
        cause = "same" if answers["same"] else "distinct"
    return "stalled", cause


def evaluate(data, receipts=None):
    result = {"requests": [], "verdict": "review", "cause": None}
    try:
        verdict, request = prepare(data)
        if request is None:
            result["verdict"] = verdict
        elif receipts is None:
            result.update(verdict=verdict, requests=[request])
        else:
            result["verdict"], result["cause"] = replay(request, receipts)
    except (KeyError, TypeError, ValueError, OverflowError, RecursionError):
        pass
    return result


def unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs))
    return result


def load(path):
    return json.loads(path.read_text(encoding="utf-8-sig"), object_pairs_hook=unique,
                      parse_constant=lambda _: require(False))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", type=Path)
    parser.add_argument("--receipts", type=Path)
    args = parser.parse_args()
    try:
        evidence = load(args.input)
        records = load(args.receipts) if args.receipts else None
        require(not args.receipts or type(records) is list)
        output = evaluate(evidence, records)
    except (OSError, ValueError, RecursionError):
        output = {"requests": [], "verdict": "review", "cause": None}
    print(json.dumps(output))
