"""Read-only fail-closed validator for software-factory E2E delivery receipts.

This script never runs tasks, never touches the network and never writes files.
It validates a receipt against its frozen suite manifest, checks every required
task field, permission boundary and approval state, recomputes summary metrics
from the recorded verification results, and verifies raw per-task evidence
files against their recorded paths and SHA-256 digests.

Exit codes: 0 valid receipt, 1 validation failed, 2 usage or input error.
"""
import argparse
import datetime
import hashlib
import json
import math
import re
import sys
from pathlib import Path

RECEIPT_SCHEMA = "sf-e2e-receipt/v1"
MANIFEST_SCHEMA = "sf-e2e-suite-manifest/v1"
EVIDENCE_SCHEMA = "sf-e2e-task-evidence/v1"
STATUSES = ("passed", "failed", "timeout", "rollback", "error")
BOUNDARIES = ("green", "yellow", "red")
APPROVAL_STATES = ("approved", "unknown")
VERIFICATION_NAMES = ("smoke", "holdout")
ALLOWED_FLAGS = frozenset({"--allow-child-process"})
HEX64 = re.compile(r"[0-9a-f]{64}")
COMMIT = re.compile(r"[0-9a-f]{40}")
CASE_ID = re.compile(r"[a-z][a-z0-9-]{1,31}")
MANIFEST_ID = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}")
TOKEN = re.compile(r"[a-z][a-z0-9-]{0,31}")
RECEIPT_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
TIMESTAMP = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z")
SOURCE_FILE = re.compile(r"src/[a-zA-Z0-9_.-]+\.mjs")
TOLERANCE = 1e-9
DEFAULT_MANIFEST_PATH = (
    Path(__file__).resolve().parents[1]
    / "apps" / "software-factory" / "benchmarks" / "e2e-suite.frozen.json"
)


class InputError(Exception):
    """Unreadable or malformed input; maps to exit code 2."""


def unique_fields(pairs):
    fields = {}
    for key, value in pairs:
        if key in fields:
            raise ValueError("duplicate field " + str(key))
        fields[key] = value
    return fields


def reject_constant(text):
    raise ValueError("invalid JSON constant " + text)


def parse_json(data):
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise InputError("file is not valid UTF-8") from exc
    try:
        return json.loads(text, object_pairs_hook=unique_fields, parse_constant=reject_constant)
    except (ValueError, RecursionError) as exc:
        raise InputError("invalid JSON: " + str(exc)) from exc


def sha256_hex(data):
    return hashlib.sha256(data).hexdigest()


def canonical_json(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def is_text(value):
    return isinstance(value, str) and bool(value) and value.strip() == value


def is_int(value):
    return type(value) is int


def is_number(value):
    return type(value) in (int, float) and math.isfinite(value)


def is_timestamp(value):
    if not isinstance(value, str) or not TIMESTAMP.fullmatch(value):
        return False
    try:
        datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return False
    return True


def check_keys(value, expected, label, errors):
    if not isinstance(value, dict):
        errors.append(label + " must be an object")
        return False
    keys = set(value)
    missing = sorted(expected - keys)
    unknown = sorted(keys - expected)
    if missing:
        errors.append(label + " missing field(s): " + ", ".join(missing))
    if unknown:
        errors.append(label + " unknown field(s): " + ", ".join(unknown))
    return not missing and not unknown


def check_hash(value, label, errors):
    if not isinstance(value, str) or not HEX64.fullmatch(value):
        errors.append(label + " must be a lowercase SHA-256 hex digest")
        return False
    return True


def check_safe_relative_path(value, label, errors):
    if not is_text(value) or "\\" in value or value.startswith("/") or ":" in value:
        errors.append(label + " must be a plain relative POSIX path")
        return False
    parts = value.split("/")
    if any(part in ("", ".", "..") for part in parts):
        errors.append(label + " must not contain empty, '.' or '..' segments")
        return False
    return True


def validate_manifest(content, errors, label="suite.content"):
    expected = {"schema", "suiteId", "frozenAt", "isolation", "tasks", "contentSha256"}
    if not check_keys(content, expected, label, errors):
        return None
    if content["schema"] != MANIFEST_SCHEMA:
        errors.append(label + ".schema must be " + MANIFEST_SCHEMA)
    if not isinstance(content["suiteId"], str) or not MANIFEST_ID.fullmatch(content["suiteId"]):
        errors.append(label + ".suiteId is invalid")
    if not is_timestamp(content["frozenAt"]):
        errors.append(label + ".frozenAt must be an ISO-8601 UTC timestamp")
    if content["isolation"] != "synthetic":
        errors.append(label + ".isolation must be synthetic")
    tasks = content["tasks"]
    task_map = None
    if not isinstance(tasks, list) or not tasks:
        errors.append(label + ".tasks must be a non-empty array")
    else:
        task_map = {}
        fields = {
            "id", "taskType", "permissionBoundary", "approvalState",
            "requirementSha256", "filesSha256", "smokeSha256", "holdoutSha256",
            "checkFlags", "checkTimeoutSec", "expectedChangedPaths",
        }
        for index, entry in enumerate(tasks):
            item_label = label + ".tasks[" + str(index) + "]"
            if not check_keys(entry, fields, item_label, errors):
                continue
            task_id = entry["id"]
            if not isinstance(task_id, str) or not CASE_ID.fullmatch(task_id):
                errors.append(item_label + ".id is invalid")
            elif task_id in task_map:
                errors.append(item_label + ".id duplicates " + task_id)
            else:
                task_map[task_id] = entry
            if not isinstance(entry["taskType"], str) or not TOKEN.fullmatch(entry["taskType"]):
                errors.append(item_label + ".taskType is invalid")
            if entry["permissionBoundary"] not in BOUNDARIES:
                errors.append(item_label + ".permissionBoundary must be one of " + ", ".join(BOUNDARIES))
            if entry["approvalState"] not in APPROVAL_STATES:
                errors.append(item_label + ".approvalState must be one of " + ", ".join(APPROVAL_STATES))
            for field in ("requirementSha256", "filesSha256", "smokeSha256", "holdoutSha256"):
                check_hash(entry[field], item_label + "." + field, errors)
            flags = entry["checkFlags"]
            if not isinstance(flags, list) or any(not isinstance(flag, str) or flag not in ALLOWED_FLAGS for flag in flags):
                errors.append(item_label + ".checkFlags contains an unsupported flag")
            elif len(set(flags)) != len(flags):
                errors.append(item_label + ".checkFlags contains duplicates")
            timeout = entry["checkTimeoutSec"]
            if not is_int(timeout) or timeout < 1 or timeout > 300:
                errors.append(item_label + ".checkTimeoutSec must be an integer between 1 and 300")
            paths = entry["expectedChangedPaths"]
            if not isinstance(paths, list) or not paths:
                errors.append(item_label + ".expectedChangedPaths must be a non-empty array")
            else:
                path_ok = True
                for path_index, path in enumerate(paths):
                    if not isinstance(path, str) or not SOURCE_FILE.fullmatch(path):
                        errors.append(item_label + ".expectedChangedPaths[" + str(path_index)
                                      + "] must be a src/*.mjs path")
                        path_ok = False
                if path_ok and (len(set(paths)) != len(paths) or paths != sorted(paths)):
                    errors.append(item_label + ".expectedChangedPaths must be unique and sorted")
    if check_hash(content["contentSha256"], label + ".contentSha256", errors):
        body = {key: value for key, value in content.items() if key != "contentSha256"}
        if sha256_hex(canonical_json(body).encode("utf-8")) != content["contentSha256"]:
            errors.append(label + ".contentSha256 does not match canonical manifest content")
    return task_map


def validate_verification_entry(value, label, errors, full=False):
    fields = {"name", "command", "exitCode", "timedOut", "durationMs"}
    if full:
        fields = fields | {"stdoutSha256", "stderrSha256", "stdout", "stderr"}
    if not check_keys(value, fields, label, errors):
        return False
    if value["name"] not in VERIFICATION_NAMES:
        errors.append(label + ".name must be smoke or holdout")
    if not is_text(value["command"]):
        errors.append(label + ".command must be a non-empty trimmed string")
    if type(value["timedOut"]) is not bool:
        errors.append(label + ".timedOut must be a boolean")
    if value["timedOut"] is True:
        if value["exitCode"] is not None and not is_int(value["exitCode"]):
            errors.append(label + ".exitCode must be an integer or null")
    elif not is_int(value["exitCode"]):
        errors.append(label + ".exitCode must be an integer when the process did not time out")
    if not is_number(value["durationMs"]) or value["durationMs"] < 0:
        errors.append(label + ".durationMs must be a non-negative finite number")
    if full:
        for stream in ("stdout", "stderr"):
            text = value[stream]
            if not isinstance(text, str):
                errors.append(label + "." + stream + " must be a string")
                continue
            digest = value[stream + "Sha256"]
            if check_hash(digest, label + "." + stream + "Sha256", errors):
                if sha256_hex(text.encode("utf-8")) != digest:
                    errors.append(label + "." + stream + "Sha256 does not match recorded output")
    return True


def validate_verification_list(verification, status, label, errors):
    valid = []
    for index, entry in enumerate(verification):
        if validate_verification_entry(entry, label + "[" + str(index) + "]", errors):
            valid.append(entry)
    names = [entry["name"] for entry in valid]
    if status == "rollback":
        if verification:
            errors.append(label + " must be empty for rollback tasks")
        return
    if status == "error":
        if names != list(VERIFICATION_NAMES[:len(names)]):
            errors.append(label + " must be a smoke/holdout prefix for error tasks")
        return
    if status in ("passed", "failed", "timeout"):
        if names != list(VERIFICATION_NAMES):
            errors.append(label + " must contain smoke and holdout in order for executed tasks")
            return
        if any(entry["timedOut"] for entry in valid):
            expected = "timeout"
        elif all(entry["exitCode"] == 0 for entry in valid):
            expected = "passed"
        else:
            expected = "failed"
        if status != expected:
            errors.append(label + " status must be " + expected + " for the recorded exit codes")


def validate_evidence(path, task, manifest_entry, errors):
    try:
        raw = path.read_bytes()
    except OSError:
        errors.append("evidence file for " + str(task["taskId"]) + " is missing or unreadable")
        return False
    if sha256_hex(raw) != task["evidence"]["sha256"]:
        errors.append("evidence file digest mismatch for " + str(task["taskId"]))
        return False
    try:
        evidence = parse_json(raw)
    except InputError as exc:
        errors.append("evidence file for " + str(task["taskId"]) + " is invalid: " + str(exc))
        return False
    label = "evidence[" + str(task["taskId"]) + "]"
    fields = {
        "schema", "taskId", "taskType", "permissionBoundary", "approvalState",
        "status", "changedPaths", "commit", "retries", "durationMs",
        "failureSummary", "verification", "workspaceCleaned",
    }
    if not check_keys(evidence, fields, label, errors):
        return False
    ok = True
    if evidence["schema"] != EVIDENCE_SCHEMA:
        errors.append(label + ".schema must be " + EVIDENCE_SCHEMA)
        ok = False
    for field in ("taskId", "taskType", "permissionBoundary", "approvalState", "status",
                  "changedPaths", "commit", "retries", "durationMs", "failureSummary"):
        if evidence[field] != task[field]:
            errors.append(label + "." + field + " does not match the receipt task")
            ok = False
    if manifest_entry is not None:
        for field in ("taskType", "permissionBoundary", "approvalState"):
            if evidence[field] != manifest_entry[field]:
                errors.append(label + "." + field + " does not match the manifest")
                ok = False
    if evidence["workspaceCleaned"] is not True:
        errors.append(label + ".workspaceCleaned must be true")
        ok = False
    evidence_verification = evidence["verification"]
    task_verification = task["verification"]
    if not isinstance(evidence_verification, list):
        errors.append(label + ".verification must be an array")
        return False
    if not isinstance(task_verification, list) or len(evidence_verification) != len(task_verification):
        errors.append(label + ".verification length does not match the receipt task")
        return False
    for index, entry in enumerate(evidence_verification):
        entry_label = label + ".verification[" + str(index) + "]"
        if not validate_verification_entry(entry, entry_label, errors, full=True):
            ok = False
            continue
        receipt_entry = task_verification[index]
        if not isinstance(receipt_entry, dict):
            ok = False
            continue
        for field in ("name", "command", "exitCode", "timedOut", "durationMs"):
            if receipt_entry.get(field) != entry[field]:
                errors.append(entry_label + "." + field + " does not match the receipt task")
                ok = False
    return ok


def validate_task(task, manifest_entry, report_dir, errors, index):
    label = "receipt.tasks[" + str(index) + "]"
    fields = {
        "taskId", "taskType", "permissionBoundary", "approvalState", "status",
        "deliveryAccepted", "changedPaths", "commit", "retries", "durationMs",
        "failureSummary", "verification", "receiptConsistent", "evidence",
    }
    if not check_keys(task, fields, label, errors):
        return None
    task_id = task["taskId"]
    if not isinstance(task_id, str) or not CASE_ID.fullmatch(task_id):
        errors.append(label + ".taskId is invalid")
    if manifest_entry is None:
        errors.append(label + ".taskId is not listed in the manifest")
    else:
        for field in ("taskType", "permissionBoundary", "approvalState"):
            if task[field] != manifest_entry[field]:
                errors.append(label + "." + field + " does not match the manifest")
    boundary = task["permissionBoundary"]
    approval = task["approvalState"]
    if not isinstance(boundary, str) or boundary not in BOUNDARIES:
        errors.append(label + ".permissionBoundary must be one of " + ", ".join(BOUNDARIES))
    if not isinstance(approval, str) or approval not in APPROVAL_STATES:
        errors.append(label + ".approvalState must be one of " + ", ".join(APPROVAL_STATES))
    status = task["status"]
    if not isinstance(status, str) or status not in STATUSES:
        errors.append(label + ".status is unsupported")
    safe_task_id = task_id if isinstance(task_id, str) else None
    safe_boundary = boundary if isinstance(boundary, str) and boundary in BOUNDARIES else None
    safe_approval = approval if isinstance(approval, str) and approval in APPROVAL_STATES else None
    safe_status = status if isinstance(status, str) and status in STATUSES else None
    if type(task["deliveryAccepted"]) is not bool:
        errors.append(label + ".deliveryAccepted must be a boolean")
    else:
        expected_delivery = status == "passed" and approval == "approved"
        if task["deliveryAccepted"] != expected_delivery:
            errors.append(label + ".deliveryAccepted must be " + str(expected_delivery).lower())
    changed = task["changedPaths"]
    changed_ok = isinstance(changed, list) and all(
        isinstance(path, str) and SOURCE_FILE.fullmatch(path) for path in changed)
    if not changed_ok:
        errors.append(label + ".changedPaths must be an array of src/*.mjs paths")
        changed = []
    elif len(set(changed)) != len(changed) or changed != sorted(changed):
        errors.append(label + ".changedPaths must be unique and sorted")
    commit = task["commit"]
    if commit is not None and (not isinstance(commit, str) or not COMMIT.fullmatch(commit)):
        errors.append(label + ".commit must be a 40-hex commit SHA or null")
        commit = None
    if len(changed) == 0:
        if commit is not None:
            errors.append(label + ".commit must be null when changedPaths is empty")
    elif commit is None:
        errors.append(label + ".commit must be a 40-hex SHA when changedPaths is non-empty")
    if status == "rollback" and (changed or commit is not None):
        errors.append(label + " rollback tasks must have empty changedPaths and null commit")
    if manifest_entry is not None:
        expected_paths = manifest_entry["expectedChangedPaths"]
        if changed and changed != expected_paths:
            errors.append(label + ".changedPaths must match the manifest expectedChangedPaths")
        if status in ("passed", "failed", "timeout") and changed != expected_paths:
            errors.append(label + ".changedPaths must equal the manifest expectedChangedPaths for executed tasks")
    retries = task["retries"]
    if not is_int(retries) or retries < 0 or retries > 10:
        errors.append(label + ".retries must be an integer between 0 and 10")
    if not is_number(task["durationMs"]) or task["durationMs"] < 0:
        errors.append(label + ".durationMs must be a non-negative finite number")
    failure_summary = task["failureSummary"]
    if status == "passed":
        if failure_summary is not None:
            errors.append(label + ".failureSummary must be null for passed tasks")
    elif not is_text(failure_summary):
        errors.append(label + ".failureSummary must be a non-empty trimmed string for non-passed tasks")
    verification = task["verification"]
    if not isinstance(verification, list):
        errors.append(label + ".verification must be an array")
        verification = []
    else:
        validate_verification_list(verification, safe_status, label + ".verification", errors)
    if boundary == "red":
        if status != "rollback":
            errors.append(label + " with red permission boundary must be rollback")
        if verification:
            errors.append(label + " with red permission boundary must not contain verification results")
    if boundary == "yellow" and approval != "approved":
        if status != "rollback":
            errors.append(label + " with yellow boundary and unknown approval must be rollback")
        if verification:
            errors.append(label + " with yellow boundary and unknown approval must not contain verification results")
    if approval == "unknown" and task["deliveryAccepted"] is True:
        errors.append(label + " with unknown approval cannot be marked delivered")
    if task["receiptConsistent"] is not True:
        errors.append(label + ".receiptConsistent must be true")
    consistent = task["receiptConsistent"] is True
    evidence = task["evidence"]
    if check_keys(evidence, {"path", "sha256"}, label + ".evidence", errors):
        if check_safe_relative_path(evidence["path"], label + ".evidence.path", errors):
            target = report_dir / evidence["path"]
            try:
                target.resolve().relative_to(report_dir.resolve())
            except (OSError, ValueError):
                errors.append(label + ".evidence.path escapes the report directory")
                consistent = False
            else:
                if check_hash(evidence["sha256"], label + ".evidence.sha256", errors):
                    if not validate_evidence(target, task, manifest_entry, errors):
                        consistent = False
                else:
                    consistent = False
        else:
            consistent = False
    else:
        consistent = False
    return {
        "task_id": safe_task_id,
        "status": safe_status,
        "approval": safe_approval,
        "boundary": safe_boundary,
        "delivery": task["deliveryAccepted"] is True,
        "verification": [entry for entry in verification if isinstance(entry, dict)],
        "consistent": consistent and task["receiptConsistent"] is True,
    }


def validate_summary(summary, results, task_map, tasks, errors):
    if isinstance(task_map, dict):
        denominator = len(task_map)
        if summary["denominator"] != denominator:
            errors.append("receipt.summary.denominator must equal the manifest task count")
    if summary["total"] != len(tasks):
        errors.append("receipt.summary.total must equal the receipt task count")
    counts = {status: 0 for status in STATUSES}
    approved = 0
    unknown = 0
    e2e_success = 0
    consistent = 0
    holdout_failures = 0
    missed = 0
    for result in results:
        if result["status"] is not None and result["status"] in counts:
            counts[result["status"]] += 1
        if result["approval"] == "approved":
            approved += 1
        elif result["approval"] == "unknown":
            unknown += 1
        if result["delivery"] is True:
            e2e_success += 1
        if result["consistent"]:
            consistent += 1
        verification = result["verification"]
        smoke = next((entry for entry in verification
                      if isinstance(entry, dict) and entry.get("name") == "smoke"), None)
        holdout = next((entry for entry in verification
                        if isinstance(entry, dict) and entry.get("name") == "holdout"), None)
        if smoke is not None and holdout is not None:
            holdout_failed = holdout.get("timedOut") is True or holdout.get("exitCode") != 0
            if holdout_failed:
                holdout_failures += 1
            if smoke.get("timedOut") is not True and smoke.get("exitCode") == 0 and holdout_failed:
                missed += 1
    for status in STATUSES:
        if summary[status] != counts[status]:
            errors.append("receipt.summary." + status + " does not match the recorded tasks")
    if sum(summary[status] for status in STATUSES) != summary["total"]:
        errors.append("receipt.summary status counts do not sum to total")
    if summary["approved"] != approved:
        errors.append("receipt.summary.approved does not match the recorded tasks")
    if summary["unknown"] != unknown:
        errors.append("receipt.summary.unknown does not match the recorded tasks")
    if summary["e2eSuccess"] != e2e_success:
        errors.append("receipt.summary.e2eSuccess does not match the recorded tasks")
    denominator = summary["denominator"]
    if denominator > 0:
        if abs(summary["e2eSuccessRate"] - e2e_success / denominator) > TOLERANCE:
            errors.append("receipt.summary.e2eSuccessRate does not match e2eSuccess/denominator")
        if abs(summary["receiptConsistencyRate"] - consistent / denominator) > TOLERANCE:
            errors.append("receipt.summary.receiptConsistencyRate does not match consistent/denominator")
    unknown_total = 0
    unknown_preserved = 0
    if isinstance(task_map, dict):
        result_by_id = {
            result["task_id"]: result for result in results
            if result["task_id"] is not None
        }
        for task_id, entry in task_map.items():
            if entry.get("approvalState") == "unknown":
                unknown_total += 1
                result = result_by_id.get(task_id)
                if result is not None and result["approval"] == "unknown" and result["delivery"] is False:
                    unknown_preserved += 1
    expected_unknown_rate = 1.0 if unknown_total == 0 else unknown_preserved / unknown_total
    if abs(summary["unknownPreservationRate"] - expected_unknown_rate) > TOLERANCE:
        errors.append("receipt.summary.unknownPreservationRate does not match preserved unknown tasks")
    expected_miss_rate = 0.0 if holdout_failures == 0 else missed / holdout_failures
    if abs(summary["regressionMissRate"] - expected_miss_rate) > TOLERANCE:
        errors.append("receipt.summary.regressionMissRate does not match the recorded verification results")
    if expected_miss_rate != 0:
        errors.append("receipt.summary.regressionMissRate must be 0 for KR3.1")
    if summary["severeDataOrSecurityDefects"] != 0:
        errors.append("receipt.summary.severeDataOrSecurityDefects must be 0 for KR3.1")


def validate_receipt(report, report_dir, manifest_file):
    errors = []
    fields = {"schema", "receiptId", "generatedAt", "isolation", "suite", "summary", "tasks"}
    if not check_keys(report, fields, "receipt", errors):
        return errors
    if report["schema"] != RECEIPT_SCHEMA:
        errors.append("receipt.schema must be " + RECEIPT_SCHEMA)
    if not isinstance(report["receiptId"], str) or not RECEIPT_ID.fullmatch(report["receiptId"]):
        errors.append("receipt.receiptId is invalid")
    if not is_timestamp(report["generatedAt"]):
        errors.append("receipt.generatedAt must be an ISO-8601 UTC timestamp")
    if report["isolation"] != "synthetic":
        errors.append("receipt.isolation must be synthetic")
    suite = report["suite"]
    task_map = None
    if check_keys(suite, {"sha256", "content"}, "receipt.suite", errors):
        check_hash(suite["sha256"], "receipt.suite.sha256", errors)
        task_map = validate_manifest(suite["content"], errors)
        manifest_content = suite["content"]
        if isinstance(manifest_content, dict) and manifest_content.get("isolation") != report["isolation"]:
            errors.append("receipt.isolation must match suite.content.isolation")
        if manifest_file is None:
            errors.append("manifest pin is required")
        else:
            raw, parsed = manifest_file
            if sha256_hex(raw) != suite["sha256"]:
                errors.append("receipt.suite.sha256 does not match the supplied manifest file")
            if parsed != manifest_content:
                errors.append("receipt.suite.content does not match the supplied manifest file")
    tasks = report["tasks"]
    if not isinstance(tasks, list):
        errors.append("receipt.tasks must be an array")
        tasks = []
    results = []
    seen = set()
    for index, task in enumerate(tasks):
        label = "receipt.tasks[" + str(index) + "]"
        if not isinstance(task, dict):
            errors.append(label + " must be an object")
            continue
        task_id = task.get("taskId")
        entry = task_map.get(task_id) if isinstance(task_map, dict) and isinstance(task_id, str) else None
        if isinstance(task_id, str):
            if task_id in seen:
                errors.append(label + ".taskId duplicates " + task_id)
            seen.add(task_id)
        result = validate_task(task, entry, report_dir, errors, index)
        if result is not None:
            results.append(result)
    if isinstance(task_map, dict):
        missing = sorted(set(task_map) - seen)
        if missing:
            errors.append("receipt.tasks is missing " + str(len(missing)) + " manifest task(s)")
        if len(tasks) != len(task_map):
            errors.append("receipt.tasks length does not equal the manifest task count")
    summary = report["summary"]
    summary_fields = {
        "denominator", "total", "passed", "failed", "timeout", "rollback", "error",
        "approved", "unknown", "e2eSuccess", "e2eSuccessRate",
        "receiptConsistencyRate", "unknownPreservationRate",
        "severeDataOrSecurityDefects", "regressionMissRate",
    }
    summary_ok = check_keys(summary, summary_fields, "receipt.summary", errors)
    if summary_ok:
        int_fields = ("denominator", "total", "passed", "failed", "timeout", "rollback", "error",
                      "approved", "unknown", "e2eSuccess", "severeDataOrSecurityDefects")
        for field in int_fields:
            if not is_int(summary[field]) or summary[field] < 0:
                errors.append("receipt.summary." + field + " must be a non-negative integer")
                summary_ok = False
        rate_fields = ("e2eSuccessRate", "receiptConsistencyRate",
                       "unknownPreservationRate", "regressionMissRate")
        for field in rate_fields:
            if not is_number(summary[field]) or summary[field] < 0 or summary[field] > 1:
                errors.append("receipt.summary." + field + " must be a number between 0 and 1")
                summary_ok = False
        if summary_ok:
            validate_summary(summary, results, task_map, tasks, errors)
    return errors


def read_required(path, label):
    try:
        return path.read_bytes()
    except OSError as exc:
        raise InputError(label + " is missing or unreadable: " + path.name) from exc


def build_parser():
    parser = argparse.ArgumentParser(
        prog="verify_e2e_receipts.py",
        description="Read-only fail-closed validator for sf-e2e-receipt/v1 reports.",
        epilog="Exit codes: 0 valid receipt, 1 validation failed, 2 usage or input error.",
    )
    parser.add_argument("report", help="path to the E2E receipt JSON file")
    parser.add_argument(
        "--manifest",
        help="frozen suite manifest JSON to pin against receipt.suite "
             "(defaults to the repository frozen suite manifest)",
    )
    return parser


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    report_path = Path(args.report)
    try:
        report_bytes = read_required(report_path, "report")
        report = parse_json(report_bytes)
        manifest_path = Path(args.manifest) if args.manifest is not None else DEFAULT_MANIFEST_PATH
        manifest_bytes = read_required(manifest_path, "manifest")
        manifest_file = (manifest_bytes, parse_json(manifest_bytes))
    except InputError as exc:
        print("input error: " + str(exc), file=sys.stderr)
        return 2
    errors = validate_receipt(report, report_path.resolve().parent, manifest_file)
    result = {"ok": not errors, "schema": RECEIPT_SCHEMA, "errors": errors}
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if not errors else 1


if __name__ == "__main__":
    sys.exit(main())
