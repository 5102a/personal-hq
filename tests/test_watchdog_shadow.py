import json
import runpy
import unittest
from pathlib import Path

api = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/watchdog_shadow.py"))
evaluate = api["evaluate"]


def receipt(data, **changes):
    request, = evaluate(data)["requests"]
    item, = request["arguments"]["items"]
    values = dict(advanced=False, noise=True, blocked=False, same=True)
    values.update(changes)
    results = [dict(id=q["id"], status="ok", answer=values[q["id"]], model="fixture",
                    confidence=.9, p_yes=.9 if values[q["id"]] else .1,
                    wave=1, needs_review=False) for q in item["questions"]]
    call = dict(status="ok", wave=1, http_status=200, elapsed_ms=9, cost_usd=.01)
    row = dict(id=item["id"], status="ok", advice="assist", needs_review=False,
               receipts=[call], results=results)
    batch = dict(items=[row], needs_review=False, calls=1, known_cost_usd=.01,
                 cost_usd=.01, elapsed_ms=9)
    return [dict(request=request, reply=dict(isError=False, structuredContent=batch))]


class WatchdogTest(unittest.TestCase):
    def setUp(self):
        self.data = {
            "task": "fixture",
            "version": "v1",
            "previous": {
                "task": "fixture",
                "version": "v1",
                "minute": 100,
                "receipt": "a",
                "artifact": "x",
                "tests": "x"
            },
            "current": {
                "task": "fixture",
                "version": "v1",
                "minute": 130,
                "receipt": "b",
                "artifact": "x",
                "tests": "x"
            },
            "fault": False,
            "waiting": False,
            "stalled_checks": 1,
            "export": {
                "approved": True,
                "source": "synthetic",
                "goal": "确认所有分片均可读取",
                "before": "正在等待读取队列，尚未读到任一分片。",
                "after": "仍在排队，尚无分片读完，仅刷新了时间。",
                "prior_issue": "读取队列满，等待可用槽位。",
                "new_issue": "队列无空位，等待释放读取槽位。"
            },
            "reminder": {
                "task": "fixture",
                "version": "v1",
                "minute": 120,
                "issue": "a"
            },
            "issue": "b"
        }

    def test_boundary(self):
        for key, value, expected in [
            ("waiting", True, "waiting"), ("fault", True, "fault"),
            ("export", {"approved": 1}, "review"),
        ]:
            result = evaluate(dict(self.data, **{key: value}))
            self.assertEqual(result, dict(requests=[], verdict=expected, cause=None))
        for key, value, expected in [
            ("minute", 129, "not_due"), ("version", "v2", "review"),
            ("task", "another", "review"), ("artifact", "new", "local_check"),
            ("tests", "new", "local_check"), ("receipt", "a", "unchanged"),
        ]:
            result = evaluate(dict(self.data, current=dict(self.data["current"], **{key: value})))
            self.assertEqual(result, dict(requests=[], verdict=expected, cause=None))

    def test_minimal(self):
        self.data["export"]["private"] = "NEVER_EXPORT"
        for change in [dict(issue="a"), dict(stalled_checks=0),
                       dict(reminder=dict(self.data["reminder"], minute=100))]:
            request, = evaluate(dict(self.data, **change))["requests"]
            self.assertEqual(len(request["arguments"]["items"][0]["questions"]), 3)
            for token in ("fixture", "NEVER_EXPORT", "prior_issue"):
                self.assertNotIn(token, json.dumps(request))

    def test_cause_only_for_stall(self):
        for change, verdict, cause in [
            ({}, "stalled", "same"), (dict(same=False), "stalled", "distinct"),
            (dict(advanced=True, noise=False), "progress", None),
            (dict(advanced=True), "review", None), (dict(noise=False), "review", None),
            (dict(blocked=True), "review", None),
        ]:
            self.assertEqual(evaluate(self.data, receipt(self.data, **change)),
                             dict(requests=[], verdict=verdict, cause=cause))

    def test_replay_binding(self):
        records = receipt(self.data)
        for bad in [[], records * 2, {}, [None]]:
            self.assertEqual(evaluate(self.data, bad)["verdict"], "review")
        for change in [dict(stalled_checks=2),
                       dict(export=dict(self.data["export"], after="changed"))]:
            self.assertEqual(evaluate(dict(self.data, **change), records)["verdict"], "review")
        for row in ("previous", "current", "reminder"):
            self.data[row]["version"] = "v2"
        self.data["version"] = "v2"
        self.assertEqual(evaluate(self.data, records)["verdict"], "review")

    def test_corrupt(self):
        for mutate in [
            lambda record, batch, row, first: record["reply"].update(isError=True),
            lambda record, batch, row, first: record["request"].update(id="stale"),
            lambda record, batch, row, first: batch.update(calls=True),
            lambda record, batch, row, first: batch.update(cost_usd=0),
            lambda record, batch, row, first: row.update(id="stale"),
            lambda record, batch, row, first: row["receipts"][0].update(http_status=500),
            lambda record, batch, row, first: row["results"].append(first),
            lambda record, batch, row, first: row["results"].pop(),
            lambda record, batch, row, first: first.update(needs_review=True),
            lambda record, batch, row, first: first.update(p_yes=.4, confidence=.6),
            lambda record, batch, row, first: first.update(p_yes=.8),
        ]:
            records = receipt(self.data)
            batch = records[0]["reply"]["structuredContent"]
            row = batch["items"][0]
            mutate(records[0], batch, row, row["results"][0])
            self.assertEqual(evaluate(self.data, records), dict(requests=[], verdict="review", cause=None))


if __name__ == "__main__":
    unittest.main()
