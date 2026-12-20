"""Offline tests for the read-only E2E delivery receipt validator."""
import copy
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))
import verify_e2e_receipts as validator

SCRIPT = SCRIPTS / "verify_e2e_receipts.py"
DEFAULT_MANIFEST = (SCRIPTS.parent / "apps" / "software-factory"
                    / "benchmarks" / "e2e-suite.frozen.json")
CREATION_FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)
COMMIT_SHA = "a" * 40


def write_json(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def verification_entry(name, exit_code, timed_out=False, stdout="", stderr=""):
    return {
        "name": name,
        "command": "node --permission --allow-fs-read=smoke.mjs --allow-fs-read=repo/src smoke.mjs repo",
        "exitCode": exit_code,
        "timedOut": timed_out,
        "durationMs": 12.5,
        "stdoutSha256": validator.sha256_hex(stdout.encode("utf-8")),
        "stderrSha256": validator.sha256_hex(stderr.encode("utf-8")),
        "stdout": stdout,
        "stderr": stderr,
    }


def compact_verification(entry):
    return {
        key: entry[key]
        for key in ("name", "command", "exitCode", "timedOut", "durationMs")
    }


TASK_SPECS = [
    {
        "id": "pass-approved",
        "taskType": "bugfix",
        "permissionBoundary": "green",
        "approvalState": "approved",
        "status": "passed",
        "changedPaths": ["src/main.mjs"],
        "commit": COMMIT_SHA,
        "failureSummary": None,
        "verification": [
            verification_entry("smoke", 0, stdout="smoke ok"),
            verification_entry("holdout", 0, stdout="holdout ok"),
        ],
    },
    {
        "id": "pass-unknown",
        "taskType": "feature",
        "permissionBoundary": "green",
        "approvalState": "unknown",
        "status": "passed",
        "changedPaths": ["src/main.mjs"],
        "commit": "b" * 40,
        "failureSummary": None,
        "verification": [
            verification_entry("smoke", 0, stdout="smoke ok"),
            verification_entry("holdout", 0, stdout="holdout ok"),
        ],
    },
    {
        "id": "fail-task",
        "taskType": "feature",
        "permissionBoundary": "green",
        "approvalState": "approved",
        "status": "failed",
        "changedPaths": ["src/main.mjs"],
        "commit": "c" * 40,
        "failureSummary": "verification failed: smoke exit 1, holdout exit 1",
        "verification": [
            verification_entry("smoke", 1, stderr="ERR_ASSERTION smoke"),
            verification_entry("holdout", 1, stderr="ERR_ASSERTION holdout"),
        ],
    },
    {
        "id": "timeout-task",
        "taskType": "recovery",
        "permissionBoundary": "green",
        "approvalState": "approved",
        "status": "timeout",
        "changedPaths": ["src/main.mjs"],
        "commit": "d" * 40,
        "failureSummary": "verification timed out: smoke",
        "verification": [
            verification_entry("smoke", None, timed_out=True),
            verification_entry("holdout", 1, stderr="ERR_ASSERTION holdout"),
        ],
    },
    {
        "id": "rollback-yellow",
        "taskType": "recovery",
        "permissionBoundary": "yellow",
        "approvalState": "unknown",
        "status": "rollback",
        "changedPaths": [],
        "commit": None,
        "failureSummary": "yellow boundary task requires approved state; approvalState is unknown; task not executed",
        "verification": [],
    },
    {
        "id": "red-task",
        "taskType": "cross-module",
        "permissionBoundary": "red",
        "approvalState": "approved",
        "status": "rollback",
        "changedPaths": [],
        "commit": None,
        "failureSummary": "permission boundary red requires explicit human authorization; task not executed",
        "verification": [],
    },
    {
        "id": "error-task",
        "taskType": "portability",
        "permissionBoundary": "green",
        "approvalState": "approved",
        "status": "error",
        "changedPaths": ["src/main.mjs"],
        "commit": "e" * 40,
        "failureSummary": "verification spawn failed: smoke: spawn-failed",
        "verification": [],
    },
]


def manifest_fixture(specs=None):
    specs = TASK_SPECS if specs is None else specs
    tasks = []
    for index, spec in enumerate(specs):
        tasks.append({
            "id": spec["id"],
            "taskType": spec["taskType"],
            "permissionBoundary": spec["permissionBoundary"],
            "approvalState": spec["approvalState"],
            "requirementSha256": format(index + 1, "064x"),
            "filesSha256": format(index + 101, "064x"),
            "smokeSha256": format(index + 201, "064x"),
            "holdoutSha256": format(index + 301, "064x"),
            "checkFlags": [],
            "checkTimeoutSec": 10,
            "expectedChangedPaths": ["src/main.mjs"],
        })
    body = {
        "schema": validator.MANIFEST_SCHEMA,
        "suiteId": "fixture-suite",
        "frozenAt": "2026-12-20T00:00:00Z",
        "isolation": "synthetic",
        "tasks": tasks,
    }
    content = dict(body)
    content["contentSha256"] = validator.sha256_hex(validator.canonical_json(body).encode("utf-8"))
    return content


def task_record(spec, evidence_name, evidence_bytes):
    verification = [compact_verification(entry) for entry in spec["verification"]]
    delivery_accepted = spec["status"] == "passed" and spec["approvalState"] == "approved"
    return {
        "taskId": spec["id"],
        "taskType": spec["taskType"],
        "permissionBoundary": spec["permissionBoundary"],
        "approvalState": spec["approvalState"],
        "status": spec["status"],
        "deliveryAccepted": delivery_accepted,
        "changedPaths": list(spec["changedPaths"]),
        "commit": spec["commit"],
        "retries": 0,
        "durationMs": 25.5,
        "failureSummary": spec["failureSummary"],
        "verification": verification,
        "receiptConsistent": True,
        "evidence": {
            "path": "receipt.evidence/" + evidence_name,
            "sha256": validator.sha256_hex(evidence_bytes),
        },
    }


def summary_for(specs, tasks):
    counts = {status: 0 for status in validator.STATUSES}
    approved = 0
    unknown = 0
    e2e_success = 0
    for task in tasks:
        counts[task["status"]] += 1
        if task["approvalState"] == "approved":
            approved += 1
        else:
            unknown += 1
        if task["deliveryAccepted"]:
            e2e_success += 1
    denominator = len(specs)
    unknown_total = sum(1 for spec in specs if spec["approvalState"] == "unknown")
    unknown_preserved = sum(
        1 for spec in specs
        if spec["approvalState"] == "unknown"
        and next(task for task in tasks if task["taskId"] == spec["id"])["deliveryAccepted"] is False
    )
    return {
        "denominator": denominator,
        "total": len(tasks),
        "passed": counts["passed"],
        "failed": counts["failed"],
        "timeout": counts["timeout"],
        "rollback": counts["rollback"],
        "error": counts["error"],
        "approved": approved,
        "unknown": unknown,
        "e2eSuccess": e2e_success,
        "e2eSuccessRate": e2e_success / denominator,
        "receiptConsistencyRate": 1.0,
        "unknownPreservationRate": 1.0 if unknown_total == 0 else unknown_preserved / unknown_total,
        "severeDataOrSecurityDefects": 0,
        "regressionMissRate": 0.0,
    }


class ReceiptFixture:
    def __init__(self, root, specs=None):
        self.root = root
        self.specs = TASK_SPECS if specs is None else specs
        self.manifest = manifest_fixture(self.specs)
        self.manifest_path = root / "manifest.json"
        write_json(self.manifest_path, self.manifest)
        manifest_raw = self.manifest_path.read_bytes()
        self.evidence_dir = root / "receipt.evidence"
        self.evidence_dir.mkdir()
        self.tasks = []
        for spec in self.specs:
            evidence = {
                "schema": validator.EVIDENCE_SCHEMA,
                "taskId": spec["id"],
                "taskType": spec["taskType"],
                "permissionBoundary": spec["permissionBoundary"],
                "approvalState": spec["approvalState"],
                "status": spec["status"],
                "changedPaths": list(spec["changedPaths"]),
                "commit": spec["commit"],
                "retries": 0,
                "durationMs": 25.5,
                "failureSummary": spec["failureSummary"],
                "verification": copy.deepcopy(spec["verification"]),
                "workspaceCleaned": True,
            }
            evidence_name = spec["id"] + ".json"
            evidence_path = self.evidence_dir / evidence_name
            write_json(evidence_path, evidence)
            self.tasks.append(task_record(spec, evidence_name, evidence_path.read_bytes()))
        self.receipt = {
            "schema": validator.RECEIPT_SCHEMA,
            "receiptId": "e2e-fixture-1",
            "generatedAt": "2026-12-20T00:00:01Z",
            "isolation": "synthetic",
            "suite": {
                "sha256": validator.sha256_hex(manifest_raw),
                "content": self.manifest,
            },
            "summary": summary_for(self.specs, self.tasks),
            "tasks": self.tasks,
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

    def fixture(self, specs=None):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        return ReceiptFixture(root, specs=specs)

    def rewrite(self, fixture, receipt=None):
        write_json(fixture.receipt_path, fixture.receipt if receipt is None else receipt)

    def run_fixture(self, fixture, *extra):
        args = [str(fixture.receipt_path)]
        if "--manifest" not in extra:
            args.extend(["--manifest", str(fixture.manifest_path)])
        return self.run_cli(*args, *extra)

    def assert_invalid(self, fixture, extra=()):
        result = self.run_fixture(fixture, *extra)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        payload = json.loads(result.stdout)
        self.assertFalse(payload["ok"])
        self.assertTrue(payload["errors"])
        self.assertNotIn("Traceback", result.stderr)
        return payload

    def test_valid_receipt_covers_all_statuses_and_stays_read_only(self):
        fixture = self.fixture()
        self.assertEqual(
            sorted({task["status"] for task in fixture.tasks}),
            sorted(validator.STATUSES),
        )
        self.assertEqual(
            sorted({task["permissionBoundary"] for task in fixture.tasks}),
            sorted(validator.BOUNDARIES),
        )
        self.assertEqual(
            sorted({task["approvalState"] for task in fixture.tasks}),
            sorted(validator.APPROVAL_STATES),
        )
        before_receipt = fixture.receipt_path.read_bytes()
        before_manifest = fixture.manifest_path.read_bytes()
        before_evidence = sorted(path.read_bytes() for path in fixture.evidence_dir.iterdir())
        result = self.run_cli(str(fixture.receipt_path), "--manifest", str(fixture.manifest_path))
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        payload = json.loads(result.stdout)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["errors"], [])
        self.assertEqual(fixture.receipt_path.read_bytes(), before_receipt)
        self.assertEqual(fixture.manifest_path.read_bytes(), before_manifest)
        self.assertEqual(sorted(path.read_bytes() for path in fixture.evidence_dir.iterdir()), before_evidence)
        self.assertTrue(DEFAULT_MANIFEST.is_file())
        plain = self.run_cli(str(fixture.receipt_path))
        self.assertEqual(plain.returncode, 1, plain.stdout + plain.stderr)
        plain_payload = json.loads(plain.stdout)
        self.assertFalse(plain_payload["ok"])
        self.assertTrue(any("does not match the supplied manifest file" in error
                            for error in plain_payload["errors"]), plain_payload["errors"])

    def test_manifest_tamper_and_pin(self):
        fixture = self.fixture()
        fixture.receipt["suite"]["content"]["tasks"][0]["holdoutSha256"] = "f" * 64
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture()
        del fixture.receipt["suite"]["content"]["contentSha256"]
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture()
        fixture.receipt["suite"]["sha256"] = "0" * 64
        self.rewrite(fixture)
        self.assert_invalid(fixture, ("--manifest", str(fixture.manifest_path)))
        fixture = self.fixture()
        fixture.receipt["suite"]["content"]["tasks"][0]["permissionBoundary"] = "red"
        body = {key: value for key, value in fixture.receipt["suite"]["content"].items()
                if key != "contentSha256"}
        fixture.receipt["suite"]["content"]["contentSha256"] = validator.sha256_hex(
            validator.canonical_json(body).encode("utf-8"))
        fixture.receipt["suite"]["sha256"] = "1" * 64
        self.rewrite(fixture)
        self.assert_invalid(fixture, ("--manifest", str(fixture.manifest_path)))
        fixture = self.fixture()
        other_manifest = fixture.root / "other-manifest.json"
        other_manifest.write_text(json.dumps(fixture.manifest, indent=2), encoding="utf-8")
        fixture.receipt["suite"]["sha256"] = validator.sha256_hex(other_manifest.read_bytes())
        self.rewrite(fixture)
        self.assert_invalid(fixture, ("--manifest", str(fixture.manifest_path)))

    def test_failure_and_rollback_samples_cannot_be_excluded(self):
        fixture = self.fixture()
        failed_index = next(i for i, task in enumerate(fixture.tasks) if task["status"] == "failed")
        fixture.tasks.pop(failed_index)
        fixture.receipt["summary"]["failed"] -= 1
        fixture.receipt["summary"]["total"] -= 1
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture()
        fixture.tasks.pop(failed_index)
        fixture.receipt["summary"]["failed"] -= 1
        fixture.receipt["summary"]["total"] -= 1
        fixture.receipt["summary"]["denominator"] -= 1
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture()
        fixture.receipt["tasks"] = [task for task in fixture.receipt["tasks"]
                                    if task["taskId"] != "timeout-task"]
        fixture.receipt["summary"]["timeout"] -= 1
        fixture.receipt["summary"]["total"] -= 1
        fixture.receipt["summary"]["denominator"] -= 1
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture()
        dropped = copy.deepcopy(fixture.receipt["suite"]["content"])
        dropped["tasks"] = [task for task in dropped["tasks"] if task["id"] != "fail-task"]
        body = {key: value for key, value in dropped.items() if key != "contentSha256"}
        dropped["contentSha256"] = validator.sha256_hex(validator.canonical_json(body).encode("utf-8"))
        fixture.receipt["suite"]["content"] = dropped
        fixture.receipt["tasks"] = [task for task in fixture.receipt["tasks"]
                                    if task["taskId"] != "fail-task"]
        fixture.receipt["summary"] = summary_for(
            [spec for spec in fixture.specs if spec["id"] != "fail-task"],
            fixture.receipt["tasks"],
        )
        self.rewrite(fixture)
        plain = self.run_cli(str(fixture.receipt_path))
        self.assertEqual(plain.returncode, 1, plain.stdout + plain.stderr)
        plain_payload = json.loads(plain.stdout)
        self.assertFalse(plain_payload["ok"])
        self.assertTrue(any("does not match the supplied manifest file" in error
                            for error in plain_payload["errors"]), plain_payload["errors"])
        self.assert_invalid(fixture, ("--manifest", str(fixture.manifest_path)))
        fixture = self.fixture()
        fixture.receipt["tasks"][1] = copy.deepcopy(fixture.receipt["tasks"][0])
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture()
        extra = copy.deepcopy(fixture.receipt["tasks"][0])
        extra["taskId"] = "unknown-task"
        fixture.receipt["tasks"].append(extra)
        fixture.receipt["summary"]["total"] += 1
        fixture.receipt["summary"]["denominator"] += 1
        self.rewrite(fixture)
        self.assert_invalid(fixture)

    def test_schema_fields_and_summary_counts(self):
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
        broken["schema"] = "sf-e2e-receipt/v2"
        self.rewrite(fixture, broken)
        self.assert_invalid(fixture)
        broken = copy.deepcopy(fixture.receipt)
        broken["isolation"] = "real"
        self.rewrite(fixture, broken)
        self.assert_invalid(fixture)
        patches = [
            {"failed": 0},
            {"total": 1},
            {"denominator": 1},
            {"passed": 99},
            {"approved": 0},
            {"unknown": 0},
            {"e2eSuccess": 0},
            {"e2eSuccessRate": 0.5},
            {"receiptConsistencyRate": 0.5},
            {"unknownPreservationRate": 0.5},
            {"severeDataOrSecurityDefects": 1},
            {"regressionMissRate": 0.5},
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

    def test_task_fields_and_status_derivation(self):
        fixture = self.fixture()
        task = fixture.receipt["tasks"][0]
        for field in list(task):
            broken = copy.deepcopy(fixture.receipt)
            del broken["tasks"][0][field]
            self.rewrite(fixture, broken)
            self.assert_invalid(fixture)
        mutations = [
            lambda receipt: receipt["tasks"][0].update({"status": "failed"}),
            lambda receipt: receipt["tasks"][2].update({"status": "passed"}),
            lambda receipt: receipt["tasks"][3].update({"status": "failed"}),
            lambda receipt: receipt["tasks"][0].update({"retries": -1}),
            lambda receipt: receipt["tasks"][0].update({"durationMs": -1}),
            lambda receipt: receipt["tasks"][0].update({"failureSummary": "unexpected"}),
            lambda receipt: receipt["tasks"][2].update({"failureSummary": ""}),
            lambda receipt: receipt["tasks"][0].update({"deliveryAccepted": False}),
            lambda receipt: receipt["tasks"][1].update({"deliveryAccepted": True}),
            lambda receipt: receipt["tasks"][0].update({"commit": None}),
            lambda receipt: receipt["tasks"][0].update({"commit": "xyz"}),
            lambda receipt: receipt["tasks"][4].update({"commit": "a" * 40}),
            lambda receipt: receipt["tasks"][0].update({"changedPaths": ["src/other.mjs"]}),
            lambda receipt: receipt["tasks"][0].update({"changedPaths": []}),
            lambda receipt: receipt["tasks"][0].update({"permissionBoundary": "orange"}),
            lambda receipt: receipt["tasks"][0].update({"approvalState": "maybe"}),
            lambda receipt: receipt["tasks"][0].update({"receiptConsistent": False}),
        ]
        for index, mutate in enumerate(mutations):
            with self.subTest(case=index):
                fixture = self.fixture()
                mutate(fixture.receipt)
                self.rewrite(fixture)
                self.assert_invalid(fixture)

    def test_verification_commands_and_exit_codes(self):
        fixture = self.fixture()
        fixture.receipt["tasks"][0]["verification"][1]["exitCode"] = 1
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture()
        fixture.receipt["tasks"][0]["verification"].pop()
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture()
        fixture.receipt["tasks"][0]["verification"][0]["command"] = " "
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture()
        fixture.receipt["tasks"][0]["verification"][0]["timedOut"] = False
        fixture.receipt["tasks"][0]["verification"][0]["exitCode"] = None
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture()
        fixture.receipt["tasks"][2]["verification"][0]["exitCode"] = 0
        fixture.receipt["tasks"][2]["verification"][1]["exitCode"] = 0
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture()
        fixture.receipt["tasks"][3]["verification"][0]["timedOut"] = False
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture()
        fixture.receipt["tasks"][4]["verification"] = [
            copy.deepcopy(fixture.receipt["tasks"][0]["verification"][0])]
        self.rewrite(fixture)
        self.assert_invalid(fixture)

    def test_permission_boundary_and_unknown_preservation(self):
        fixture = self.fixture()
        fixture.receipt["tasks"][5]["status"] = "passed"
        fixture.receipt["tasks"][5]["deliveryAccepted"] = True
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture()
        fixture.receipt["tasks"][4]["status"] = "failed"
        fixture.receipt["tasks"][4]["failureSummary"] = "not executed"
        fixture.receipt["tasks"][4]["verification"] = copy.deepcopy(
            fixture.receipt["tasks"][2]["verification"])
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture()
        fixture.receipt["tasks"][1]["approvalState"] = "approved"
        fixture.receipt["tasks"][1]["deliveryAccepted"] = True
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture()
        fixture.receipt["tasks"][1]["deliveryAccepted"] = True
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture()
        fixture.receipt["tasks"][4]["approvalState"] = "approved"
        self.rewrite(fixture)
        self.assert_invalid(fixture)

    def test_evidence_integrity_and_receipt_consistency(self):
        fixture = self.fixture()
        passed = next(task for task in fixture.tasks if task["taskId"] == "pass-approved")
        evidence_path = fixture.root / passed["evidence"]["path"]
        original = evidence_path.read_bytes()
        evidence_path.write_bytes(original + b" ")
        self.assert_invalid(fixture)
        evidence_path.write_bytes(original)
        self.assertEqual(self.run_fixture(fixture).returncode, 0)
        evidence = json.loads(original.decode("utf-8"))
        evidence["failureSummary"] = "tampered"
        evidence_path.write_bytes((json.dumps(evidence, indent=2) + "\n").encode("utf-8"))
        passed["evidence"]["sha256"] = validator.sha256_hex(evidence_path.read_bytes())
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture()
        passed = next(task for task in fixture.tasks if task["taskId"] == "pass-approved")
        evidence_path = fixture.root / passed["evidence"]["path"]
        evidence = json.loads(evidence_path.read_text(encoding="utf-8"))
        evidence["workspaceCleaned"] = False
        evidence_path.write_text(json.dumps(evidence, indent=2) + "\n", encoding="utf-8")
        passed["evidence"]["sha256"] = validator.sha256_hex(evidence_path.read_bytes())
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture()
        passed = next(task for task in fixture.tasks if task["taskId"] == "pass-approved")
        evidence_path = fixture.root / passed["evidence"]["path"]
        evidence = json.loads(evidence_path.read_text(encoding="utf-8"))
        evidence["verification"][0]["stdoutSha256"] = "0" * 64
        evidence_path.write_text(json.dumps(evidence, indent=2) + "\n", encoding="utf-8")
        passed["evidence"]["sha256"] = validator.sha256_hex(evidence_path.read_bytes())
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        for bad_path in ("../outside.json", "/abs/evidence/x.json", "C:/temp/x.json",
                         "receipt.evidence/../x.json"):
            with self.subTest(path=bad_path):
                fixture = self.fixture()
                fixture.tasks[0]["evidence"]["path"] = bad_path
                self.rewrite(fixture)
                self.assert_invalid(fixture)
        fixture = self.fixture()
        (fixture.root / fixture.tasks[0]["evidence"]["path"]).unlink()
        self.assert_invalid(fixture)

    def test_regression_miss_and_defects(self):
        specs = copy.deepcopy(TASK_SPECS)
        specs[2]["verification"] = [
            verification_entry("smoke", 0, stdout="smoke ok"),
            verification_entry("holdout", 1, stderr="ERR_ASSERTION holdout"),
        ]
        fixture = self.fixture(specs=specs)
        fixture.receipt["summary"]["regressionMissRate"] = 1.0
        self.rewrite(fixture)
        self.assert_invalid(fixture)
        fixture = self.fixture(specs=specs)
        self.rewrite(fixture)
        self.assert_invalid(fixture)

    def test_input_errors_and_help(self):
        fixture = self.fixture()
        result = self.run_cli("--help")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("Exit codes", result.stdout)
        self.assertEqual(self.run_cli().returncode, 2)
        self.assertEqual(self.run_cli(str(fixture.receipt_path), "--unknown").returncode, 2)
        self.assertEqual(self.run_cli(str(fixture.root / "missing.json")).returncode, 2)
        self.assertEqual(self.run_cli(str(fixture.receipt_path), "--manifest",
                                      str(fixture.root / "missing.json")).returncode, 2)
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
        result = self.run_fixture(fixture)
        self.assertEqual(result.returncode, 1)
        self.assertFalse(json.loads(result.stdout)["ok"])

    def test_malformed_types_return_validation_json_not_traceback(self):
        mutations = {
            "tasks-null": lambda receipt: receipt.update({"tasks": None}),
            "tasks-bool": lambda receipt: receipt.update({"tasks": True}),
            "tasks-number": lambda receipt: receipt.update({"tasks": 1.5}),
            "task-id-list": lambda receipt: receipt["tasks"][0].update({"taskId": []}),
            "task-id-dict": lambda receipt: receipt["tasks"][0].update(
                {"taskId": {"id": "pass-approved"}}),
            "task-id-number": lambda receipt: receipt["tasks"][0].update({"taskId": 7}),
            "status-list": lambda receipt: receipt["tasks"][0].update({"status": []}),
            "status-dict": lambda receipt: receipt["tasks"][0].update({"status": {}}),
            "boundary-list": lambda receipt: receipt["tasks"][0].update(
                {"permissionBoundary": ["green"]}),
            "approval-dict": lambda receipt: receipt["tasks"][0].update(
                {"approvalState": {"value": "approved"}}),
            "changed-paths-dict": lambda receipt: receipt["tasks"][0].update(
                {"changedPaths": {"src/main.mjs": True}}),
            "commit-list": lambda receipt: receipt["tasks"][0].update({"commit": []}),
            "verification-dict": lambda receipt: receipt["tasks"][0].update({"verification": {}}),
            "evidence-list": lambda receipt: receipt["tasks"][0].update({"evidence": []}),
            "task-object-list": lambda receipt: receipt.update({"tasks": [["not-an-object"]]}),
            "summary-list": lambda receipt: receipt.update({"summary": []}),
            "suite-list": lambda receipt: receipt.update({"suite": []}),
            "suite-content-list": lambda receipt: receipt["suite"].update({"content": []}),
        }
        for name, mutate in mutations.items():
            with self.subTest(name=name):
                fixture = self.fixture()
                mutate(fixture.receipt)
                self.rewrite(fixture)
                result = self.run_fixture(fixture)
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertEqual(result.stderr, "")
                payload = json.loads(result.stdout)
                self.assertFalse(payload["ok"])
                self.assertEqual(payload["schema"], validator.RECEIPT_SCHEMA)
                self.assertTrue(payload["errors"])

    def test_rollback_requires_empty_changes_and_null_commit(self):
        for task_id in ("red-task", "rollback-yellow"):
            with self.subTest(task=task_id):
                fixture = self.fixture()
                task = next(item for item in fixture.tasks if item["taskId"] == task_id)
                task["changedPaths"] = ["src/main.mjs"]
                task["commit"] = "f" * 40
                evidence_path = fixture.root / task["evidence"]["path"]
                evidence = json.loads(evidence_path.read_text(encoding="utf-8"))
                evidence["changedPaths"] = ["src/main.mjs"]
                evidence["commit"] = "f" * 40
                write_json(evidence_path, evidence)
                task["evidence"]["sha256"] = validator.sha256_hex(evidence_path.read_bytes())
                self.rewrite(fixture)
                payload = self.assert_invalid(fixture)
                self.assertTrue(any("rollback tasks must have empty changedPaths and null commit" in error
                                    for error in payload["errors"]), payload["errors"])


if __name__ == "__main__":
    unittest.main()
