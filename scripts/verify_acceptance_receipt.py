"""Read-only fail-closed validator for software-factory blind acceptance receipts.

This script never runs a benchmark, never touches the network and never writes
files. It checks that a receipt is internally consistent and that its raw
evidence files match the recorded paths and SHA-256 digests.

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

RECEIPT_SCHEMA = "sf-acceptance-receipt/v1"
MANIFEST_SCHEMA = "sf-holdout-manifest/v1"
EVIDENCE_SCHEMA = "sf-acceptance-evidence/v1"
STATUSES = ("passed", "failed", "timeout", "rollback", "error")
ISOLATIONS = ("synthetic", "real")
ALLOWED_FLAGS = frozenset({"--allow-child-process"})
HEX64 = re.compile(r"[0-9a-f]{64}")
CASE_ID = re.compile(r"[a-z][a-z0-9-]{1,31}")
MANIFEST_ID = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}")
TOKEN = re.compile(r"[a-z][a-z0-9-]{0,31}")
RECEIPT_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
TIMESTAMP = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z")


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


def validate_manifest(content, errors, label="manifest.content"):
    expected = {"schema", "manifestId", "frozenAt", "isolation", "cases", "contentSha256"}
    if not check_keys(content, expected, label, errors):
        return None
    if content["schema"] != MANIFEST_SCHEMA:
        errors.append(label + ".schema must be " + MANIFEST_SCHEMA)
    if not isinstance(content["manifestId"], str) or not MANIFEST_ID.fullmatch(content["manifestId"]):
        errors.append(label + ".manifestId is invalid")
    if not is_timestamp(content["frozenAt"]):
        errors.append(label + ".frozenAt must be an ISO-8601 UTC timestamp")
    if content["isolation"] not in ISOLATIONS:
        errors.append(label + ".isolation must be one of " + ", ".join(ISOLATIONS))
    cases = content["cases"]
    case_ids = None
    if not isinstance(cases, list) or not cases:
        errors.append(label + ".cases must be a non-empty array")
    else:
        case_ids = []
        seen = set()
        for index, entry in enumerate(cases):
            item_label = label + ".cases[" + str(index) + "]"
            fields = {"id", "taskType", "complexity", "smokeSha256", "holdoutSha256",
                      "checkFlags", "checkTimeoutSec"}
            if not check_keys(entry, fields, item_label, errors):
                continue
            case_id = entry["id"]
            if not isinstance(case_id, str) or not CASE_ID.fullmatch(case_id):
                errors.append(item_label + ".id is invalid")
            elif case_id in seen:
                errors.append(item_label + ".id duplicates " + case_id)
            else:
                seen.add(case_id)
                case_ids.append(case_id)
            for field in ("taskType", "complexity"):
                if not isinstance(entry[field], str) or not TOKEN.fullmatch(entry[field]):
                    errors.append(item_label + "." + field + " is invalid")
            check_hash(entry["smokeSha256"], item_label + ".smokeSha256", errors)
            check_hash(entry["holdoutSha256"], item_label + ".holdoutSha256", errors)
            flags = entry["checkFlags"]
            if not isinstance(flags, list) or any(not isinstance(flag, str) or flag not in ALLOWED_FLAGS for flag in flags):
                errors.append(item_label + ".checkFlags contains an unsupported flag")
            elif len(set(flags)) != len(flags):
                errors.append(item_label + ".checkFlags contains duplicates")
            timeout = entry["checkTimeoutSec"]
            if not is_int(timeout) or timeout < 1 or timeout > 300:
                errors.append(item_label + ".checkTimeoutSec must be an integer between 1 and 300")
    if check_hash(content["contentSha256"], label + ".contentSha256", errors):
        body = {key: value for key, value in content.items() if key != "contentSha256"}
        if sha256_hex(canonical_json(body).encode("utf-8")) != content["contentSha256"]:
            errors.append(label + ".contentSha256 does not match canonical manifest content")
    return case_ids


def validate_process(value, label, errors):
    fields = {"exitCode", "timedOut", "durationMs", "stdoutSha256", "stderrSha256", "stdout", "stderr"}
    if not check_keys(value, fields, label, errors):
        return False
    if type(value["timedOut"]) is not bool:
        errors.append(label + ".timedOut must be a boolean")
    if value["timedOut"] is True:
        if value["exitCode"] is not None and not is_int(value["exitCode"]):
            errors.append(label + ".exitCode must be an integer or null")
    elif not is_int(value["exitCode"]):
        errors.append(label + ".exitCode must be an integer when the process did not time out")
    if not is_number(value["durationMs"]) or value["durationMs"] < 0:
        errors.append(label + ".durationMs must be a non-negative finite number")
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


def validate_evidence(path, sample, isolation, errors):
    try:
        raw = path.read_bytes()
    except OSError:
        errors.append("evidence file for " + sample["caseId"] + " is missing or unreadable")
        return
    if sha256_hex(raw) != sample["evidence"]["sha256"]:
        errors.append("evidence file digest mismatch for " + sample["caseId"])
        return
    try:
        evidence = parse_json(raw)
    except InputError as exc:
        errors.append("evidence file for " + sample["caseId"] + " is invalid: " + str(exc))
        return
    label = "evidence[" + sample["caseId"] + "/" + str(sample["trial"]) + "]"
    fields = {"schema", "caseId", "trial", "status", "source", "candidate", "smoke", "holdout", "errorCode"}
    if not check_keys(evidence, fields, label, errors):
        return
    if evidence["schema"] != EVIDENCE_SCHEMA:
        errors.append(label + ".schema must be " + EVIDENCE_SCHEMA)
    if evidence["caseId"] != sample["caseId"] or evidence["trial"] != sample["trial"]:
        errors.append(label + " does not identify the recorded sample")
    if evidence["source"] != isolation:
        errors.append(label + ".source must match receipt isolation")
    if evidence["candidate"] not in ("baseline", "provided"):
        errors.append(label + ".candidate must be baseline or provided")
    status = evidence["status"]
    if status not in STATUSES:
        errors.append(label + ".status is unsupported")
        return
    if status != sample["status"]:
        errors.append(label + ".status does not match the receipt sample")
    smoke = evidence["smoke"]
    holdout = evidence["holdout"]
    error_code = evidence["errorCode"]
    if smoke is None and holdout is None:
        if status not in ("rollback", "error"):
            errors.append(label + " with no process results must be rollback or error")
        if not is_text(error_code) or not TOKEN.fullmatch(error_code):
            errors.append(label + ".errorCode must be a lowercase token for rollback or error")
        return
    if status in ("rollback", "error"):
        errors.append(label + " with process results cannot be rollback or error")
        return
    if error_code is not None:
        errors.append(label + ".errorCode must be null when process results exist")
    process_ok = validate_process(smoke, label + ".smoke", errors)
    process_ok = validate_process(holdout, label + ".holdout", errors) and process_ok
    if not process_ok:
        return
    timed_out = smoke["timedOut"] or holdout["timedOut"]
    if timed_out:
        expected = "timeout"
    elif smoke["exitCode"] == 0 and holdout["exitCode"] == 0:
        expected = "passed"
    else:
        expected = "failed"
    if status != expected:
        errors.append(label + ".status must be " + expected + " for the recorded process results")


def validate_receipt(report, report_dir, manifest_file):
    errors = []
    fields = {"schema", "receiptId", "generatedAt", "trials", "isolation", "grader", "manifest", "summary", "samples"}
    if not check_keys(report, fields, "receipt", errors):
        return errors
    if report["schema"] != RECEIPT_SCHEMA:
        errors.append("receipt.schema must be " + RECEIPT_SCHEMA)
    if not isinstance(report["receiptId"], str) or not RECEIPT_ID.fullmatch(report["receiptId"]):
        errors.append("receipt.receiptId is invalid")
    if not is_timestamp(report["generatedAt"]):
        errors.append("receipt.generatedAt must be an ISO-8601 UTC timestamp")
    trials = report["trials"]
    if not is_int(trials) or trials < 1 or trials > 20:
        errors.append("receipt.trials must be an integer between 1 and 20")
        trials = None
    isolation = report["isolation"]
    if isolation not in ISOLATIONS:
        errors.append("receipt.isolation must be one of " + ", ".join(ISOLATIONS))
    grader = report["grader"]
    if check_keys(grader, {"independent", "context"}, "receipt.grader", errors):
        if grader["independent"] is not True:
            errors.append("receipt.grader.independent must be true")
        if not isinstance(grader["context"], str) or not TOKEN.fullmatch(grader["context"]):
            errors.append("receipt.grader.context is invalid")
    manifest = report["manifest"]
    case_ids = None
    if check_keys(manifest, {"sha256", "content"}, "receipt.manifest", errors):
        check_hash(manifest["sha256"], "receipt.manifest.sha256", errors)
        case_ids = validate_manifest(manifest["content"], errors)
        content = manifest["content"]
        if isinstance(content, dict) and content.get("isolation") in ISOLATIONS and isolation in ISOLATIONS:
            if content["isolation"] != isolation:
                errors.append("receipt.isolation must match manifest.content.isolation")
        if manifest_file is not None and isinstance(content, dict):
            raw, parsed = manifest_file
            if sha256_hex(raw) != manifest["sha256"]:
                errors.append("receipt.manifest.sha256 does not match the supplied manifest file")
            if parsed != content:
                errors.append("receipt.manifest.content does not match the supplied manifest file")
    summary = report["summary"]
    summary_fields = {"total", "passed", "failed", "timeout", "rollback", "error", "denominator"}
    summary_ok = check_keys(summary, summary_fields, "receipt.summary", errors)
    if summary_ok:
        for field in summary_fields:
            if not is_int(summary[field]) or summary[field] < 0:
                errors.append("receipt.summary." + field + " must be a non-negative integer")
                summary_ok = False
    samples = report["samples"]
    if not isinstance(samples, list):
        errors.append("receipt.samples must be an array")
        samples = []
    seen_pairs = set()
    counts = {status: 0 for status in STATUSES}
    sample_fields = {"caseId", "trial", "status", "source", "graderIndependent", "durationMs", "evidence"}
    for index, sample in enumerate(samples):
        label = "receipt.samples[" + str(index) + "]"
        if not check_keys(sample, sample_fields, label, errors):
            continue
        case_id = sample["caseId"]
        if case_ids is not None and case_id not in case_ids:
            errors.append(label + ".caseId is not listed in the manifest")
        trial = sample["trial"]
        if not is_int(trial) or trials is None or trial < 1 or trial > trials:
            errors.append(label + ".trial is out of range")
        else:
            pair = (case_id, trial)
            if pair in seen_pairs:
                errors.append(label + " duplicates sample " + str(case_id) + "/" + str(trial))
            seen_pairs.add(pair)
        status = sample["status"]
        if status not in STATUSES:
            errors.append(label + ".status is unsupported")
        else:
            counts[status] += 1
        if sample["source"] not in ISOLATIONS:
            errors.append(label + ".source is invalid")
        elif isolation in ISOLATIONS and sample["source"] != isolation:
            errors.append(label + ".source must match receipt isolation")
        if sample["graderIndependent"] is not True:
            errors.append(label + ".graderIndependent must be true")
        if not is_number(sample["durationMs"]) or sample["durationMs"] < 0:
            errors.append(label + ".durationMs must be a non-negative finite number")
        evidence = sample["evidence"]
        if check_keys(evidence, {"path", "sha256"}, label + ".evidence", errors):
            if check_safe_relative_path(evidence["path"], label + ".evidence.path", errors):
                target = report_dir / evidence["path"]
                try:
                    target.resolve().relative_to(report_dir.resolve())
                except (OSError, ValueError):
                    errors.append(label + ".evidence.path escapes the report directory")
                else:
                    if check_hash(evidence["sha256"], label + ".evidence.sha256", errors):
                        validate_evidence(target, sample, isolation, errors)
    if case_ids is not None and trials is not None:
        expected_pairs = {(case_id, trial) for case_id in case_ids for trial in range(1, trials + 1)}
        missing = sorted(expected_pairs - seen_pairs)
        if missing:
            errors.append("receipt.samples is missing " + str(len(missing)) + " expected case/trial sample(s)")
        if len(samples) != len(expected_pairs):
            errors.append("receipt.samples length does not equal manifest cases times trials")
        if summary_ok:
            if summary["denominator"] != len(expected_pairs):
                errors.append("receipt.summary.denominator must equal manifest cases times trials")
            if summary["total"] != len(samples):
                errors.append("receipt.summary.total must equal the sample count")
            for status in STATUSES:
                if summary[status] != counts[status]:
                    errors.append("receipt.summary." + status + " does not match the recorded samples")
            total_counted = sum(summary[status] for status in STATUSES)
            if total_counted != summary["total"]:
                errors.append("receipt.summary status counts do not sum to total")
    return errors


def read_required(path, label):
    try:
        return path.read_bytes()
    except OSError as exc:
        raise InputError(label + " is missing or unreadable: " + path.name) from exc


def build_parser():
    parser = argparse.ArgumentParser(
        prog="verify_acceptance_receipt.py",
        description="Read-only fail-closed validator for sf-acceptance-receipt/v1 reports.",
        epilog="Exit codes: 0 valid receipt, 1 validation failed, 2 usage or input error.",
    )
    parser.add_argument("report", help="path to the acceptance receipt JSON file")
    parser.add_argument("--manifest", help="optional frozen manifest JSON to pin against receipt.manifest")
    return parser


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    report_path = Path(args.report)
    try:
        report_bytes = read_required(report_path, "report")
        report = parse_json(report_bytes)
        manifest_file = None
        if args.manifest is not None:
            manifest_path = Path(args.manifest)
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
