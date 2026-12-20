"""Offline tests for the read-only blind acceptance receipt validator."""
import copy
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))
import verify_acceptance_receipt as validator

SCRIPT = SCRIPTS / "verify_acceptance_receipt.py"
CREATION_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def manifest_fixture(case_ids=("page-end", "zero-cost")):
    cases = []
    for index, case_id in enumerate(case_ids):
        cases.append({
            "id": case_id,
            "taskType": "bugfix",
            "complexity": "low",
            "smokeSha256": format(index + 1, "064x"),
            "holdoutSha256": format(index + 11, "064x"),
            "checkFlags": [],
            "checkTimeoutSec": 10,
        })
    body = {
        "schema": validator.MANIFEST_SCHEMA,
        "manifestId": "fixture-manifest",
        "frozenAt": "2026-12-20T00:00:00Z",
        "isolation": "synthetic",
        "cases": cases,
    }
    content = dict(body)
    content["contentSha256"] = validator.sha256_hex(validator.canonical_json(body).encode("utf-8"))
    return content


def process_fixture(exit_code, timed_out=False, stdout="", stderr=""):
    return {
        "exitCode": exit_code,
        "timedOut": timed_out,
        "durationMs": 12.5,
        "stdoutSha256": validator.sha256_hex(stdout.encode("utf-8")),
        "stderrSha256": validator.sha256_hex(stderr.encode("utf-8")),
        "stdout": stdout,
        "stderr": stderr,
    }


def evidence_for(case_id, trial, status, source):
    evidence = {
        "schema": validator.EVIDENCE_SCHEMA,
        "caseId": case_id,
        "trial": trial,
        "status": status,
        "source": source,
        "candidate": "baseline",
        "smoke": None,
        "holdout": None,
        "errorCode": None,
    }
    if status == "passed":
        evidence["smoke"] = process_fixture(0, stdout="smoke ok")
        evidence["holdout"] = process_fixture(0, stdout="holdout ok")
    elif status == "failed":
        evidence["smoke"] = process_fixture(0, stdout="smoke ok")
        evidence["holdout"] = process_fixture(1, stderr="ERR_ASSERTION")
    elif status == "timeout":
        evidence["smoke"] = process_fixture(0, stdout="smoke ok")
        evidence["holdout"] = process_fixture(None, timed_out=True)
    elif status == "rollback":
        evidence["errorCode"] = "workspace-prepare-failed"
    elif status == "error":
        evidence["errorCode"] = "spawn-failed"
    return evidence


class ReceiptFixture:
    def __init__(self, root, case_ids=("page-end", "zero-cost"), trials=1):
        self.root = root
        self.trials = trials
        self.manifest = manifest_fixture(case_ids)
        self.manifest_path = root / "manifest.json"
        write_json(self.manifest_path, self.manifest)
        manifest_raw = self.manifest_path.read_bytes()
        self.evidence_dir = root / "receipt.evidence"
        self.evidence_dir.mkdir()
        self.samples = []
        statuses = ["passed", "failed", "timeout", "rollback", "error"]
        index = 0
        for case_id in case_ids:
            for trial in range(1, trials + 1):
                status = statuses[index % len(statuses)] if len(case_ids) * trials >= len(statuses) else statuses[index]
                index += 1
                name = case_id + "--trial-" + str(trial) + ".json"
                evidence = evidence_for(case_id, trial, status, "synthetic")
                evidence_path = self.evidence_dir / name
                write_json(evidence_path, evidence)
                digest = validator.sha256_hex(evidence_path.read_bytes())
                self.samples.append({
                    "caseId": case_id,
                    "trial": trial,
                    "status": status,
                    "source": "synthetic",
                    "graderIndependent": True,
                    "durationMs": 25.5,
                    "evidence": {"path": "receipt.evidence/" + name, "sha256": digest},
                })
        summary = {status: 0 for status in validator.STATUSES}
        for sample in self.samples:
            summary[sample["status"]] += 1
        summary["total"] = len(self.samples)
        summary["denominator"] = len(case_ids) * trials
        self.receipt = {
            "schema": validator.RECEIPT_SCHEMA,
            "receiptId": "blind-fixture-1",
            "generatedAt": "2026-12-20T00:00:01Z",
            "trials": trials,
            "isolation": "synthetic",
            "grader": {"independent": True, "context": "isolated-process"},
            "manifest": {
                "sha256": validator.sha256_hex(manifest_raw),
                "content": self.manifest,
            },
            "summary": summary,
            "samples": self.samples,
        }
        self.receipt_path = root / "receipt.json"
        write_json(self.receipt_path, self.receipt)


class ValidatorTests(unittest.TestCase):
    def run_cli(self, *args):
        return subprocess.run(
            [sys.executable, "-I", "-B", str(SCRIPT), *args],
            capture_output=True, text=True, encoding="utf-8", timeout=30,
            creationflags=CREATION_FLAGS,
        )

    def fixture(self, case_ids=("page-end", "zero-cost"), trials=1):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        return ReceiptFixture(root, case_ids=case_ids, trials=trials)

    def rewrite(self, fixture, receipt=None):
        write_json(fixture.receipt_path, fixture.receipt if receipt is None else receipt)

    def assert_invalid(self, fixture, extra=()):
        result = self.run_cli(str(fixture.receipt_path), *extra)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        payload = json.loads(result.stdout)
        self.assertFalse(payload["ok"])
        self.assertTrue(payload["errors"])
        return payload

    def test_valid_receipt_counts_all_statuses_and_stays_read_only(self):
        fixture = self.fixture(case_ids=("page-end", "zero-cost", "status-filter"), trials=2)
        self.assertEqual(
            sorted({sample["status"] for sample in fixture.samples}),
            sorted(validator.STATUSES),
        )
        before_receipt = fixture.receipt_path.read_bytes()
        before_manifest = fixture.manifest_path.read_bytes()
        before_evidence = sorted(p.read_bytes() for p in fixture.evidence_dir.iterdir())
        result = self.run_cli(str(fixture.receipt_path), "--manifest", str(fixture.manifest_path))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        payload = json.loads(result.stdout)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["errors"], [])
        self.assertEqual(fixture.receipt_path.read_bytes(), before_receipt)
        self.assertEqual(fixture.manifest_path.read_bytes(), before_manifest)
        self.assertEqual(sorted(p.read_bytes() for p in fixture.evidence_dir.iterdir()), before_evidence)

    def test_manifest_tamper_and_pin(self):
        fixture = self.fixture()
        fixture.receipt["manifest"]["content"]["cases"][0]["holdoutSha256"] = "f" * 64
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture()
        del fixture.receipt["manifest"]["content"]["contentSha256"]
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture()
        fixture.receipt["manifest"]["sha256"] = "0" * 64
        self.rewrite(fixture)
        self.assert_invalid(fixture, ("--manifest", str(fixture.manifest_path)))
        fixture = self.fixture()
        other_manifest = fixture.root / "other-manifest.json"
        other_manifest.write_text(json.dumps(fixture.manifest), encoding="utf-8")
        fixture.receipt["manifest"]["sha256"] = validator.sha256_hex(other_manifest.read_bytes())
        self.rewrite(fixture)
        self.assert_invalid(fixture, ("--manifest", str(fixture.manifest_path)))

    def test_deleted_or_missing_samples_fail_closed(self):
        fixture = self.fixture(case_ids=("page-end", "zero-cost", "status-filter"), trials=2)
        failed_index = next(i for i, sample in enumerate(fixture.samples) if sample["status"] == "failed")
        removed = fixture.samples.pop(failed_index)
        fixture.receipt["summary"]["failed"] -= 1
        fixture.receipt["summary"]["total"] -= 1
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture(case_ids=("page-end", "zero-cost", "status-filter"), trials=2)
        fixture.samples.pop(failed_index)
        fixture.receipt["summary"]["failed"] -= 1
        fixture.receipt["summary"]["total"] -= 1
        fixture.receipt["summary"]["denominator"] -= 1
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture()
        fixture.samples[1] = copy.deepcopy(fixture.samples[0])
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture()
        extra = copy.deepcopy(fixture.samples[0])
        extra["caseId"] = "unknown-case"
        fixture.samples.append(extra)
        fixture.receipt["summary"]["total"] += 1
        fixture.receipt["summary"]["denominator"] += 1
        fixture.receipt["summary"][extra["status"]] += 1
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture(case_ids=("page-end",), trials=1)
        fixture.receipt["trials"] = 2
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        self.assertEqual(removed["status"], "failed")

    def test_summary_count_inconsistency(self):
        patches = [
            {"failed": 0},
            {"total": 1},
            {"denominator": 1},
            {"passed": 99},
        ]
        for patch in patches:
            with self.subTest(patch=patch):
                fixture = self.fixture()
                fixture.receipt["summary"].update(patch)
                self.rewrite(fixture)
                self.assert_invalid(fixture)
        fixture = self.fixture()
        del fixture.receipt["summary"]["rollback"]
        self.rewrite(fixture)
        self.assert_invalid(fixture)

    def test_schema_fields_isolation_and_grader(self):
        fixture = self.fixture()
        for field in list(fixture.receipt):
            broken = copy.deepcopy(fixture.receipt)
            del broken[field]
            self.rewrite(fixture, broken)
            self.assert_invalid(fixture)
        broken = copy.deepcopy(fixture.receipt)
        broken["unexpected"] = True
        self.rewrite(fixture, broken)
        self.assert_invalid(fixture)
        broken = copy.deepcopy(fixture.receipt)
        broken["schema"] = "sf-acceptance-receipt/v2"
        self.rewrite(fixture, broken)
        self.assert_invalid(fixture)
        broken = copy.deepcopy(fixture.receipt)
        broken["grader"]["independent"] = False
        self.rewrite(fixture, broken)
        self.assert_invalid(fixture)
        broken = copy.deepcopy(fixture.receipt)
        broken["samples"][0]["graderIndependent"] = False
        self.rewrite(fixture, broken)
        self.assert_invalid(fixture)
        broken = copy.deepcopy(fixture.receipt)
        broken["isolation"] = "real"
        self.rewrite(fixture, broken)
        self.assert_invalid(fixture)
        broken = copy.deepcopy(fixture.receipt)
        broken["samples"][0]["source"] = "real"
        self.rewrite(fixture, broken)
        self.assert_invalid(fixture)
        broken = copy.deepcopy(fixture.receipt)
        broken["manifest"]["content"]["cases"] = []
        body = {key: value for key, value in broken["manifest"]["content"].items() if key != "contentSha256"}
        broken["manifest"]["content"]["contentSha256"] = validator.sha256_hex(
            validator.canonical_json(body).encode("utf-8"))
        self.rewrite(fixture, broken)
        self.assert_invalid(fixture)
        broken = copy.deepcopy(fixture.receipt)
        broken["generatedAt"] = "not-a-date"
        self.rewrite(fixture, broken)
        self.assert_invalid(fixture)
        broken = copy.deepcopy(fixture.receipt)
        broken["trials"] = 0
        self.rewrite(fixture, broken)
        self.assert_invalid(fixture)

    def test_evidence_integrity_and_status_derivation(self):
        fixture = self.fixture()
        passed = next(sample for sample in fixture.samples if sample["status"] == "passed")
        evidence_path = fixture.root / passed["evidence"]["path"]
        original = evidence_path.read_bytes()
        evidence_path.write_bytes(original + b" ")
        self.assert_invalid(fixture)
        evidence_path.write_bytes(original)
        self.assertEqual(self.run_cli(str(fixture.receipt_path)).returncode, 0)

        evidence = json.loads(original.decode("utf-8"))
        evidence["holdout"] = process_fixture(1, stderr="ERR_ASSERTION")
        evidence_path.write_bytes((json.dumps(evidence, indent=2) + "\n").encode("utf-8"))
        passed["evidence"]["sha256"] = validator.sha256_hex(evidence_path.read_bytes())
        self.rewrite(fixture)
        self.assert_invalid(fixture)

        fixture = self.fixture()
        passed = next(sample for sample in fixture.samples if sample["status"] == "passed")
        evidence_path = fixture.root / passed["evidence"]["path"]
        evidence = json.loads(evidence_path.read_text(encoding="utf-8"))
        evidence["smoke"]["stdoutSha256"] = "0" * 64
        evidence_path.write_text(json.dumps(evidence, indent=2) + "\n", encoding="utf-8")
        passed["evidence"]["sha256"] = validator.sha256_hex(evidence_path.read_bytes())
        self.rewrite(fixture)
        self.assert_invalid(fixture)

        for bad_path in ("../outside.json", "/abs/receipt.evidence/x.json", "C:/temp/x.json", "receipt.evidence/../x.json"):
            with self.subTest(path=bad_path):
                fixture = self.fixture()
                fixture.samples[0]["evidence"]["path"] = bad_path
                self.rewrite(fixture)
                self.assert_invalid(fixture)

        fixture = self.fixture()
        (fixture.root / fixture.samples[0]["evidence"]["path"]).unlink()
        self.assert_invalid(fixture)

    def test_input_errors_and_help(self):
        fixture = self.fixture()
        result = self.run_cli("--help")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("Exit codes", result.stdout)
        self.assertEqual(self.run_cli().returncode, 2)
        self.assertEqual(self.run_cli(str(fixture.receipt_path), "--unknown").returncode, 2)
        self.assertEqual(self.run_cli(str(fixture.root / "missing.json")).returncode, 2)
        self.assertEqual(self.run_cli(str(fixture.receipt_path), "--manifest", str(fixture.root / "missing.json")).returncode, 2)
        broken = fixture.root / "broken.json"
        broken.write_text("{not json", encoding="utf-8")
        self.assertEqual(self.run_cli(str(broken)).returncode, 2)
        duplicate = fixture.root / "duplicate.json"
        duplicate.write_text('{"schema":"a","schema":"b"}', encoding="utf-8")
        self.assertEqual(self.run_cli(str(duplicate)).returncode, 2)
        self.assertEqual(self.run_cli(str(fixture.receipt_path), str(fixture.receipt_path)).returncode, 2)

    def test_non_object_root_is_validation_failure(self):
        fixture = self.fixture()
        fixture.receipt_path.write_text("[]", encoding="utf-8")
        result = self.run_cli(str(fixture.receipt_path))
        self.assertEqual(result.returncode, 1)
        self.assertFalse(json.loads(result.stdout)["ok"])


if __name__ == "__main__":
    unittest.main()
