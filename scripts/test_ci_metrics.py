"""Offline tests for scripts/ci_metrics.py. No network, no repository writes.

Fixtures are synthetic. Secret-looking values are assembled at runtime so no
credential-shaped literal is ever stored in this file.
"""
import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import ci_metrics as metrics

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tests"))
try:
    from local_scratch import local_scratch
except ImportError:  # pragma: no cover - only when the helper is unavailable
    local_scratch = None

BASE_TIME = datetime(2026, 1, 1, tzinfo=timezone.utc)
REPO_ROOT = Path(__file__).resolve().parents[1]


def scratch():
    """Temporary directory, preferring the repository's fixed local scratch."""
    if local_scratch is not None and sys.platform == "win32":
        return local_scratch()
    return tempfile.TemporaryDirectory()


def stamp(minutes):
    """Deterministic UTC timestamp string."""
    return (BASE_TIME + timedelta(minutes=minutes)).strftime("%Y-%m-%dT%H:%M:%SZ")


def job_record(run_index, name, attempt=1, conclusion="success", start_offset=1, end_offset=3):
    """One synthetic job."""
    return {
        "id": run_index * 100 + attempt,
        "name": name,
        "status": "completed",
        "conclusion": conclusion,
        "created_at": stamp(run_index * 10 + start_offset),
        "started_at": stamp(run_index * 10 + start_offset),
        "completed_at": stamp(run_index * 10 + end_offset),
        "run_attempt": attempt,
    }


def run_record(index, conclusion="success", attempt=1, jobs=None, started_offset=1, name="CI"):
    """One synthetic completed run."""
    record = {
        "id": 1000 + index,
        "name": name,
        "head_branch": "main",
        "event": "push",
        "status": "completed",
        "conclusion": conclusion,
        "created_at": stamp(index * 10),
        "run_started_at": stamp(index * 10 + started_offset),
        "updated_at": stamp(index * 10 + 9),
        "run_attempt": attempt,
    }
    record["jobs"] = jobs if jobs is not None else [
        job_record(index, "governance", attempt=attempt, end_offset=3 + index % 5)]
    return record


def rerun_record(index):
    """A run whose first attempt failed and whose second attempt succeeded."""
    first = job_record(index, "unit", attempt=1, conclusion="failure", start_offset=1, end_offset=4)
    second = job_record(index, "unit", attempt=2, conclusion="success", start_offset=7, end_offset=9)
    return run_record(index, conclusion="success", attempt=2, jobs=[first, second],
                      started_offset=7)


def collection(runs, caches=None, probe=None, window=20):
    """A collection payload in the tool's own schema."""
    return {
        "schema": metrics.SCHEMA_COLLECTION,
        "source": "fixture",
        "repo": "owner/name",
        "branch": "main",
        "workflow": None,
        "window": window,
        "collected_at": "2026-01-01T00:00:00+00:00",
        "runs": runs,
        "caches": caches if caches is not None else [],
        "log_probe": probe if probe is not None else {
            "enabled": False, "bytes_cap": 1024, "records": []},
    }


def full_window(count=20):
    """`count` eligible runs whose wall clock spans are 120..360 seconds."""
    return [run_record(index) for index in range(count)]


def run_cli(argv):
    """Invoke the CLI in-process and capture stdout, stderr and the exit code."""
    out = io.StringIO()
    err = io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        code = metrics.main(argv)
    return code, out.getvalue(), err.getvalue()


def write_fixture(directory, payload, name="collection.json"):
    """Write a collection file and return its path."""
    path = Path(directory) / name
    path.write_text(json.dumps(payload), encoding="utf-8")
    return path


def fake_token():
    """A credential-shaped string that is never stored literally in this file."""
    return "gh" + "p_" + "A" * 30


class PercentileTests(unittest.TestCase):
    def test_nearest_rank_boundaries(self):
        self.assertEqual(metrics.nearest_rank([7], 50), 7)
        self.assertEqual(metrics.nearest_rank([7], 95), 7)
        nineteen = list(range(1, 20))
        self.assertEqual(metrics.nearest_rank(nineteen, 50), 10)
        self.assertEqual(metrics.nearest_rank(nineteen, 95), 19)
        twenty = list(range(1, 21))
        self.assertEqual(metrics.nearest_rank(twenty, 50), 10)
        self.assertEqual(metrics.nearest_rank(twenty, 95), 19)
        self.assertEqual(metrics.nearest_rank([5, 1, 3], 50), 3)
        self.assertIsNone(metrics.nearest_rank([], 95))

    def test_summarize_reports_method_and_sample_size(self):
        block = metrics.summarize([3, 1, 2], missing=1)
        self.assertEqual(block["status"], "ok")
        self.assertEqual(block["n"], 3)
        self.assertEqual(block["missing"], 1)
        self.assertEqual(block["method"], "nearest-rank")
        self.assertEqual((block["min"], block["p50"], block["p95"], block["max"]), (1, 2, 3, 3))

    def test_empty_metrics_distinguish_unknown_from_no_observations(self):
        self.assertEqual(metrics.summarize([])["status"], "unknown")
        self.assertEqual(metrics.summarize([], allow_empty=True)["status"], "no_samples")

    def test_percentiles_keep_failed_runs(self):
        runs = full_window()
        for index in (0, 5, 10, 15, 19):
            runs[index] = run_record(index, conclusion="failure")
        report = metrics.build_report(collection(runs), 20)
        wall = report["overall"]["wall_clock_seconds"]
        self.assertEqual(wall["n"], 20)
        self.assertEqual(wall["min"], 120.0)
        self.assertEqual(wall["p50"], 240.0)
        self.assertEqual(wall["p95"], 360.0)
        self.assertEqual(wall["max"], 360.0)
        self.assertEqual(report["overall"]["runs"], {"n": 20, "success": 15, "failure": 5})
        self.assertEqual(report["overall"]["success_rate"]["numerator"], 15)
        self.assertEqual(report["overall"]["success_rate"]["n"], 20)

    def test_nineteen_samples_are_not_reported_as_a_full_window(self):
        report = metrics.build_report(collection(full_window(19)), 20)
        self.assertEqual(report["status"], "insufficient_samples")
        self.assertEqual(report["sample"]["eligible_runs"], 19)
        self.assertFalse(report["kr33_window_satisfied"])
        self.assertEqual(report["overall"]["wall_clock_seconds"]["n"], 19)
        self.assertEqual(report["overall"]["wall_clock_seconds"]["p95"], 360.0)


class WindowTests(unittest.TestCase):
    def test_window_keeps_most_recent_and_counts_every_exclusion(self):
        runs = full_window(25)
        pending = run_record(99)
        pending["status"] = "in_progress"
        pending["conclusion"] = None
        cancelled = run_record(98)
        cancelled["conclusion"] = "cancelled"
        skipped = run_record(97)
        skipped["conclusion"] = "skipped"
        report = metrics.build_report(collection(runs + [pending, cancelled, skipped]), 20)
        sample = report["sample"]
        self.assertEqual(sample["eligible_runs"], 20)
        self.assertEqual(sample["eligible_available"], 25)
        self.assertEqual(sample["outside_window"], 5)
        self.assertEqual(sample["excluded"]["in_progress"], 1)
        self.assertEqual(sample["excluded"]["cancelled"], 1)
        self.assertEqual(sample["excluded"]["other"], 1)
        self.assertEqual(sample["excluded_conclusions"], {"cancelled": 1, "skipped": 1})
        self.assertEqual(report["status"], "ok")

    def test_runs_without_any_timestamp_are_excluded_not_guessed(self):
        broken = run_record(1)
        for field in ("created_at", "run_started_at", "updated_at"):
            broken[field] = None
        report = metrics.build_report(collection(full_window() + [broken]), 20)
        self.assertEqual(report["sample"]["excluded"]["missing_timestamp"], 1)
        self.assertEqual(report["sample"]["eligible_runs"], 20)

    def test_window_below_the_kr33_minimum_is_not_accepted(self):
        report = metrics.build_report(collection(full_window()), 5)
        self.assertEqual(report["status"], "insufficient_samples")
        self.assertFalse(report["kr33_window_satisfied"])
        self.assertEqual(report["sample"]["window_requested"], 5)
        self.assertEqual(report["sample"]["minimum_window"], metrics.MINIMUM_WINDOW)

    def test_timed_out_runs_count_as_failures(self):
        runs = full_window()
        runs[0] = run_record(0, conclusion="timed_out")
        report = metrics.build_report(collection(runs), 20)
        self.assertEqual(report["overall"]["runs"]["failure"], 1)
        self.assertEqual(report["sample"]["eligible_runs"], 20)


class MissingFieldTests(unittest.TestCase):
    def test_missing_timestamps_make_required_metrics_unknown(self):
        runs = []
        for index in range(20):
            record = run_record(index)
            record["run_started_at"] = None
            record["updated_at"] = None
            record["jobs"] = []
            runs.append(record)
        report = metrics.build_report(collection(runs), 20)
        self.assertEqual(report["status"], "missing_metrics")
        self.assertEqual(report["overall"]["wall_clock_seconds"]["status"], "unknown")
        self.assertEqual(report["overall"]["queue_wait_seconds"]["status"], "unknown")
        self.assertEqual(report["overall"]["run_end_source"], {"unknown": 20})
        reasons = {item["metric"] for item in report["unknown_metrics"]}
        self.assertIn("wall_clock_seconds", reasons)
        self.assertIn("queue_wait_seconds", reasons)
        self.assertIn("cache_hit_rate", reasons)

    def test_job_without_timestamps_yields_unknown_duration(self):
        runs = full_window()
        runs[0]["jobs"] = [{
            "id": 1, "name": "governance", "status": "completed", "conclusion": "success",
            "created_at": None, "started_at": None, "completed_at": None, "run_attempt": 1,
        }]
        report = metrics.build_report(collection(runs), 20)
        block = report["jobs"]["governance"]["duration_seconds"]
        self.assertEqual(block["status"], "ok")
        self.assertEqual(block["n"], 19)
        self.assertEqual(block["missing"], 1)

    def test_job_queue_wait_is_dropped_when_timestamps_disagree(self):
        runs = full_window()
        runs[0]["jobs"][0]["created_at"] = stamp(0 * 10 + 5)
        report = metrics.build_report(collection(runs), 20)
        block = report["jobs"]["governance"]["queue_wait_seconds"]
        self.assertEqual(block["n"], 19)
        self.assertEqual(block["missing"], 1)


class RerunAndLocalizationTests(unittest.TestCase):
    def rerun_collection(self):
        runs = full_window()
        for index in (1, 2, 3, 4):
            runs[index] = rerun_record(index)
        return collection(runs)

    def test_rerun_rate_and_recovered_failures_are_reported(self):
        report = metrics.build_report(self.rerun_collection(), 20)
        overall = report["overall"]
        self.assertEqual(overall["rerun_rate"]["n"], 20)
        self.assertEqual(overall["rerun_rate"]["numerator"], 4)
        self.assertEqual(overall["rerun_rate"]["value"], 0.2)
        self.assertEqual(overall["rerun_rate"]["extra_attempts"], 4)
        self.assertEqual(overall["first_attempt_failure_rate"]["numerator"], 4)
        self.assertEqual(overall["flaky_recovered"]["numerator"], 4)
        self.assertEqual(overall["runs"]["success"], 20)

    def test_queue_wait_excludes_reruns(self):
        report = metrics.build_report(self.rerun_collection(), 20)
        overall = report["overall"]
        self.assertEqual(overall["queue_wait_seconds"]["n"], 16)
        self.assertEqual(overall["queue_wait_excluded_reruns"], 4)

    def test_first_failure_localization_uses_the_earliest_failed_job(self):
        runs = full_window()
        runs[0] = run_record(0, conclusion="failure", jobs=[
            job_record(0, "unit", conclusion="failure", start_offset=1, end_offset=4),
            job_record(0, "slow", conclusion="failure", start_offset=1, end_offset=8),
        ])
        report = metrics.build_report(collection(runs), 20)
        block = report["overall"]["first_failure_localization_seconds"]
        self.assertEqual(block["status"], "ok")
        self.assertEqual(block["n"], 1)
        self.assertEqual(block["p50"], 180.0)
        self.assertEqual(block["p95"], 180.0)

    def test_first_attempt_localization_uses_the_attempt_one_proxy(self):
        report = metrics.build_report(self.rerun_collection(), 20)
        block = report["overall"]["first_attempt_failure_localization_seconds"]
        self.assertEqual(block["status"], "ok")
        self.assertEqual(block["n"], 4)
        self.assertEqual(block["p50"], 180.0)
        self.assertEqual(report["overall"]["attempt_one_execution_seconds"]["n"], 20)

    def test_no_failures_is_reported_as_no_samples_not_as_zero(self):
        report = metrics.build_report(collection(full_window()), 20)
        block = report["overall"]["first_failure_localization_seconds"]
        self.assertEqual(block["status"], "no_samples")
        self.assertEqual(block["n"], 0)


class CacheTests(unittest.TestCase):
    def test_cache_hit_rate_is_unknown_without_a_probe(self):
        report = metrics.build_report(collection(full_window()), 20)
        self.assertEqual(report["cache"]["hit_rate"]["status"], "unknown")
        self.assertEqual(report["cache"]["hit_rate"]["reason"], "log_probe_disabled")
        self.assertTrue(report["cache"]["limitations"])

    def test_cache_hit_rate_from_probe_records(self):
        probe = {"enabled": True, "bytes_cap": 4096, "records": [
            {"job_id": 1, "hits": 3, "misses": 1, "truncated": False, "bytes": 100},
            {"job_id": 2, "hits": 1, "misses": 1, "truncated": False, "bytes": 100},
            {"job_id": 3, "hits": 9, "misses": 9, "truncated": True, "bytes": 99999},
        ]}
        report = metrics.build_report(collection(full_window(), probe=probe), 20)
        hit_rate = report["cache"]["hit_rate"]
        self.assertEqual(hit_rate["status"], "ok")
        self.assertEqual(hit_rate["hits"], 4)
        self.assertEqual(hit_rate["misses"], 2)
        self.assertEqual(hit_rate["n"], 6)
        self.assertEqual(report["cache"]["probe"]["jobs_truncated"], 1)

    def test_probe_without_lookups_stays_unknown(self):
        probe = {"enabled": True, "bytes_cap": 4096, "records": [
            {"job_id": 1, "hits": 0, "misses": 0, "truncated": False, "bytes": 10}]}
        report = metrics.build_report(collection(full_window(), probe=probe), 20)
        self.assertEqual(report["cache"]["hit_rate"]["status"], "unknown")
        self.assertEqual(report["cache"]["hit_rate"]["reason"], "no_cache_lookups_observed")

    def test_inventory_is_never_presented_as_a_hit_rate(self):
        caches = [{"id": 1, "ref": "refs/heads/main", "size_in_bytes": 10,
                   "created_at": stamp(0), "last_accessed_at": stamp(5)}]
        report = metrics.build_report(collection(full_window(), caches=caches), 20)
        self.assertEqual(report["cache"]["inventory"]["entries"], 1)
        self.assertEqual(report["cache"]["inventory"]["created_in_window"], 1)
        self.assertEqual(report["cache"]["hit_rate"]["status"], "unknown")

    def test_log_marker_counting_deduplicates_repeated_keys(self):
        text = "\n".join([
            "Cache hit for: key-one",
            "Cache restored from key: key-one",
            "Cache hit occurred on the primary key key-one, not saving cache.",
            "Cache not found for input keys: other-key",
        ])
        self.assertEqual(metrics.count_cache_lookups(text), (1, 1))


class SecretTests(unittest.TestCase):
    def test_secret_patterns_are_detected(self):
        self.assertEqual(metrics.find_secret(fake_token()), "github-token")
        self.assertEqual(metrics.find_secret("Authorization: Bearer " + "x" * 30), "bearer-header")
        self.assertEqual(metrics.find_secret("AK" + "IA" + "B" * 16), "aws-key")
        self.assertIsNone(metrics.find_secret("ordinary report text"))

    def test_guard_fails_closed(self):
        with self.assertRaises(metrics.GuardError):
            metrics.guard("value " + fake_token())

    def test_unwhitelisted_fields_never_reach_the_report(self):
        runs = full_window()
        runs[0]["actor_token"] = fake_token()
        runs[0]["jobs"][0]["log_url"] = "https://example.invalid/" + fake_token()
        report = metrics.build_report(collection(runs), 20)
        rendered = metrics.render_json(report)
        self.assertNotIn(fake_token(), rendered)
        self.assertIsNone(metrics.find_secret(rendered))

    def test_evidence_write_refuses_a_secret_bearing_collection(self):
        payload = collection(full_window())
        payload["runs"][0]["actor_token"] = fake_token()
        with scratch() as directory:
            path = write_fixture(directory, payload)
            out = Path(directory) / "evidence"
            code, stdout, stderr = run_cli(["--analyze", "--in", str(path), "--out", str(out)])
            self.assertEqual(code, 2)
            self.assertIn("secret-guard", stderr)
            self.assertNotIn(fake_token(), stdout + stderr)
            self.assertFalse(out.exists())


class OfflineEndToEndTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(metrics, "gh_call",
                                       side_effect=AssertionError("network access attempted")))

    def test_fixture_round_trip_is_deterministic(self):
        with scratch() as directory:
            path = write_fixture(directory, collection(full_window()))
            first = run_cli(["--fixture", str(path), "--window", "20", "--format", "json"])
            second = run_cli(["--fixture", str(path), "--window", "20", "--format", "json"])
        self.assertEqual(first[0], 0)
        self.assertEqual(first[1], second[1])
        report = json.loads(first[1])
        self.assertEqual(report["schema"], metrics.SCHEMA_REPORT)
        self.assertEqual(report["status"], "ok")
        self.assertEqual(report["source"], "fixture")
        self.assertIn("nearest-rank", report["methods"]["percentile"])
        self.assertEqual(report["sample"]["eligible_runs"], 20)
        self.assertIsNone(metrics.find_secret(first[1]))

    def test_analyze_matches_fixture_output(self):
        with scratch() as directory:
            path = write_fixture(directory, collection(full_window()))
            fixture = run_cli(["--fixture", str(path)])
            analyzed = run_cli(["--analyze", "--in", str(path)])
        self.assertEqual(analyzed[0], 0)
        self.assertEqual(json.loads(fixture[1])["overall"], json.loads(analyzed[1])["overall"])
        self.assertEqual(json.loads(analyzed[1])["source"], "file")

    def test_markdown_output(self):
        with scratch() as directory:
            path = write_fixture(directory, collection(full_window()))
            code, stdout, _ = run_cli(["--fixture", str(path), "--format", "md"])
        self.assertEqual(code, 0)
        self.assertIn("# CI metrics report", stdout)
        self.assertIn("wall_clock_seconds", stdout)
        self.assertIsNone(metrics.find_secret(stdout))

    def test_evidence_is_written_outside_the_repository(self):
        with scratch() as directory:
            path = write_fixture(directory, collection(full_window()))
            out = Path(directory) / "evidence"
            code, _, _ = run_cli(["--fixture", str(path), "--out", str(out)])
            self.assertEqual(code, 0)
            written = sorted(item.name for item in out.iterdir())
        self.assertEqual(len(written), 2)
        self.assertTrue(any(name.startswith("ci-metrics-collection-") for name in written))
        self.assertTrue(any(name.startswith("ci-metrics-report-") for name in written))


class ExitCodeTests(unittest.TestCase):
    def test_zero_for_a_complete_window(self):
        with scratch() as directory:
            path = write_fixture(directory, collection(full_window()))
            self.assertEqual(run_cli(["--fixture", str(path)])[0], 0)

    def test_one_for_insufficient_samples(self):
        with scratch() as directory:
            path = write_fixture(directory, collection(full_window(19)))
            code, stdout, _ = run_cli(["--fixture", str(path)])
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(stdout)["status"], "insufficient_samples")

    def test_one_for_a_smaller_window(self):
        with scratch() as directory:
            path = write_fixture(directory, collection(full_window()))
            code, stdout, _ = run_cli(["--fixture", str(path), "--window", "5"])
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(stdout)["status"], "insufficient_samples")

    def test_one_for_missing_metrics(self):
        runs = []
        for index in range(20):
            record = run_record(index)
            record["run_started_at"] = None
            record["updated_at"] = None
            record["jobs"] = []
            runs.append(record)
        with scratch() as directory:
            path = write_fixture(directory, collection(runs))
            code, stdout, _ = run_cli(["--fixture", str(path)])
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(stdout)["status"], "missing_metrics")

    def test_two_for_usage_and_environment_errors(self):
        with scratch() as directory:
            path = write_fixture(directory, collection(full_window()))
            broken = write_fixture(directory, {"schema": "other"}, name="broken.json")
            cases = [
                ["--analyze"],
                ["--fixture", str(path), "--in", str(path)],
                ["--analyze", "--in", str(Path(directory) / "missing.json")],
                ["--analyze", "--in", str(broken)],
                ["--fixture", str(path), "--window", "0"],
                ["--fixture", str(path), "--log-jobs", "1"],
                ["--fixture", str(path), "--out", str(REPO_ROOT / "evidence")],
            ]
            for argv in cases:
                with self.subTest(argv=argv):
                    code, stdout, stderr = run_cli(argv)
                    self.assertEqual(code, 2)
                    self.assertEqual(stdout, "")
                    self.assertIn("ci-metrics: error:", stderr)

    def test_two_for_unknown_arguments(self):
        with self.assertRaises(SystemExit) as raised:
            with redirect_stderr(io.StringIO()):
                metrics.main(["--nope"])
        self.assertEqual(raised.exception.code, 2)


if __name__ == "__main__":
    unittest.main()
