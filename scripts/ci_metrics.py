"""Read-only CI duration, queue, rerun, first-failure and cache measurement.

Advisory only. This tool never edits workflows, branch protection, required
checks, assertions or test registration. It reads the GitHub Actions API
through the `gh` CLI and can recompute every metric offline from a saved
collection file, so a reviewer can re-derive the numbers without network
access.

Modes
-----
collect (default)     read the API through `gh`, then report
--analyze --in FILE   recompute from a saved collection file, no network
--fixture FILE        same as --analyze, marked as a synthetic fixture

Exit codes
----------
0  report produced and the requested window is satisfied
1  data unavailable: insufficient samples or a required metric is unknown
2  usage or environment error: bad arguments, `gh` failure, unusable input,
   evidence directory inside the repository, or a secret guard trip

Never print or store credentials. Job logs are read only in bounded chunks and
only cache lookup markers are counted; log text and cache keys are never
copied into the report.
"""
import argparse
import json
import math
import re
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlencode


SCHEMA_COLLECTION = "ci-metrics-collection/v1"
SCHEMA_REPORT = "ci-metrics-report/v1"
MINIMUM_WINDOW = 20
DEFAULT_LOG_BYTES = 4 * 1024 * 1024
MAX_PAGES = 5
PAGE_SIZE = 100

SUCCESS_CONCLUSIONS = {"success"}
FAILURE_CONCLUSIONS = {"failure", "timed_out", "startup_failure"}

RUN_FIELDS = ("id", "name", "head_branch", "event", "status", "conclusion",
              "created_at", "run_started_at", "updated_at", "run_attempt")
JOB_FIELDS = ("id", "name", "status", "conclusion", "created_at", "started_at",
              "completed_at", "run_attempt")
CACHE_FIELDS = ("id", "ref", "size_in_bytes", "created_at", "last_accessed_at")

SECRET_RULES = (
    ("github-token", re.compile(r"\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}")),
    ("bearer-header", re.compile(r"(?i)authorization\s*:\s*bearer\s+\S+")),
    ("private-key", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    ("aws-key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("openai-like", re.compile(r"\bsk-[A-Za-z0-9_-]{20,}\b")),
    ("credential-assignment",
     re.compile(r"(?i)\b(?:api[_-]?key|secret|password|token)\b\s*[:=]\s*[\"']?[A-Za-z0-9._-]{8,}")),
)

HIT_MARKERS = (
    re.compile(r"Cache restored from key:\s*(\S+)"),
    re.compile(r"Cache hit for:\s*(\S+)"),
)
MISS_MARKER = re.compile(r"Cache not found for input keys:")

METHODS = {
    "percentile": "nearest-rank: sort ascending, rank = ceil(p/100 * n) (1-indexed), "
                  "value = sorted[rank - 1]; n is reported with every percentile",
    "eligibility": "status == completed and conclusion in {success} or "
                   "{failure, timed_out, startup_failure}; in-progress runs and "
                   "cancelled runs are excluded and counted separately",
    "wall_clock": "run_started_at -> run end, where run end is the latest "
                  "completed_at of the latest-attempt jobs, else run updated_at",
    "queue_wait": "run created_at -> run_started_at, attempt 1 runs only; a "
                  "re-run keeps the original created_at, so its span would mix "
                  "the inter-attempt gap and is excluded",
    "job_duration": "job started_at -> job completed_at",
    "job_queue_wait": "job created_at -> job started_at, attempt 1 jobs only and "
                      "only when started_at is not earlier than created_at",
    "success_rate": "final-attempt conclusion over eligible runs",
    "rerun_rate": "runs with run_attempt > 1 divided by eligible runs; extra "
                  "attempts are reported and never folded into the success rate",
    "first_failure_localization": "run_started_at -> earliest completed_at of a "
                                  "failed job in the latest attempt",
    "first_attempt_failure_localization": "min started_at of attempt 1 jobs -> "
                                          "earliest completed_at of a failed "
                                          "attempt 1 job; the start is a proxy "
                                          "that excludes queue time",
    "cache_hit_rate": "bounded job log probe: distinct restored cache keys as "
                      "hits, 'Cache not found for input keys' lines as misses; "
                      "truncated logs are excluded from the denominator",
}


class UsageError(ValueError):
    """Bad arguments or environment. Only short non-sensitive codes are stored."""


class CollectError(RuntimeError):
    """The `gh` CLI or the API could not be used."""


class GuardError(RuntimeError):
    """The report would have contained secret-looking material."""


def parse_time(value):
    """Parse an API timestamp into an aware datetime, or None when unusable."""
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    trimmed = re.match(r"^(.*\.\d{6})\d+(.*)$", text)
    if trimmed:
        text = trimmed.group(1) + trimmed.group(2)
    try:
        moment = datetime.fromisoformat(text)
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment


def seconds_between(start, end):
    """Whole-second span, or None when either side is missing or inverted."""
    if start is None or end is None:
        return None
    delta = (end - start).total_seconds()
    if delta < 0:
        return None
    return delta


def nearest_rank(values, percent):
    """Nearest-rank percentile over an unsorted sequence."""
    if not values:
        return None
    ordered = sorted(values)
    rank = math.ceil(percent / 100 * len(ordered))
    rank = min(max(rank, 1), len(ordered))
    return ordered[rank - 1]


def summarize(values, missing=0, unit="seconds", allow_empty=False):
    """Percentile block. `unknown` means unusable data, `no_samples` means zero observations."""
    if not values:
        status = "no_samples" if allow_empty else "unknown"
        reason = "no_observations" if allow_empty else "no_usable_samples"
        return {"status": status, "reason": reason, "n": 0, "missing": missing, "unit": unit}
    ordered = sorted(values)
    return {
        "status": "ok",
        "unit": unit,
        "n": len(ordered),
        "missing": missing,
        "min": round(ordered[0], 3),
        "p50": round(nearest_rank(ordered, 50), 3),
        "p95": round(nearest_rank(ordered, 95), 3),
        "max": round(ordered[-1], 3),
        "method": "nearest-rank",
    }


def ratio(numerator, denominator, missing=0):
    """Rate block with an explicit denominator."""
    if denominator <= 0:
        return {"status": "unknown", "reason": "no_usable_samples", "n": 0, "missing": missing}
    return {
        "status": "ok",
        "n": denominator,
        "numerator": numerator,
        "value": round(numerator / denominator, 6),
        "missing": missing,
    }


def classify_run(run):
    """Return success, failure, in_progress or excluded:<conclusion>."""
    if run.get("status") != "completed":
        return "in_progress"
    conclusion = run.get("conclusion")
    if conclusion in SUCCESS_CONCLUSIONS:
        return "success"
    if conclusion in FAILURE_CONCLUSIONS:
        return "failure"
    return "excluded:" + str(conclusion or "unknown")


def run_stamp(run):
    """Ordering key for a run: created_at, then run_started_at, then updated_at."""
    for field in ("created_at", "run_started_at", "updated_at"):
        moment = parse_time(run.get(field))
        if moment is not None:
            return moment
    return None


def select_runs(runs, window):
    """Pick the most recent eligible runs and account for every exclusion."""
    eligible = []
    excluded = {"in_progress": 0, "cancelled": 0, "other": 0, "missing_timestamp": 0}
    conclusions = {}
    for run in runs:
        kind = classify_run(run)
        if kind in ("success", "failure"):
            stamp = run_stamp(run)
            if stamp is None:
                excluded["missing_timestamp"] += 1
                continue
            eligible.append((stamp, run.get("id") or 0, run))
            continue
        if kind == "in_progress":
            excluded["in_progress"] += 1
            continue
        label = kind.split(":", 1)[1]
        conclusions[label] = conclusions.get(label, 0) + 1
        if label == "cancelled":
            excluded["cancelled"] += 1
        else:
            excluded["other"] += 1
    eligible.sort(key=lambda item: (item[0], item[1]), reverse=True)
    chosen = eligible[:window]
    stamps = [item[0] for item in chosen]
    return {
        "selected": [item[2] for item in chosen],
        "eligible_total": len(eligible),
        "outside_window": max(0, len(eligible) - len(chosen)),
        "excluded": excluded,
        "excluded_conclusions": conclusions,
        "oldest_created_at": stamps[-1].isoformat() if stamps else None,
        "newest_created_at": stamps[0].isoformat() if stamps else None,
    }


def attempt_of(run):
    """Latest attempt number of a run, or None when the API omitted it."""
    attempt = run.get("run_attempt")
    if isinstance(attempt, int) and not isinstance(attempt, bool) and attempt >= 1:
        return attempt
    return None


def jobs_of(run):
    """Jobs attached to a run, tolerating a missing or malformed list."""
    jobs = run.get("jobs")
    return [job for job in jobs if isinstance(job, dict)] if isinstance(jobs, list) else []


def jobs_for_attempt(run, attempt):
    """Jobs of one attempt; falls back to the highest attempt present."""
    jobs = jobs_of(run)
    if attempt is None:
        return jobs
    matched = [job for job in jobs if job.get("run_attempt") == attempt]
    if matched or not jobs:
        return matched
    highest = max((job.get("run_attempt") or 0) for job in jobs)
    return [job for job in jobs if (job.get("run_attempt") or 0) == highest]


def attempt_one_jobs(run):
    """Attempt 1 jobs, or an empty list when the collection cannot show them."""
    jobs = jobs_of(run)
    matched = [job for job in jobs if job.get("run_attempt") == 1]
    if matched:
        return matched
    if attempt_of(run) in (None, 1):
        return jobs
    return []


def failed_jobs(jobs):
    """Jobs whose conclusion counts as a failure."""
    return [job for job in jobs if job.get("conclusion") in FAILURE_CONCLUSIONS]


def earliest_completion(jobs):
    """Earliest completed_at among the given jobs."""
    stamps = [parse_time(job.get("completed_at")) for job in jobs]
    stamps = [stamp for stamp in stamps if stamp is not None]
    return min(stamps) if stamps else None


def latest_completion(jobs):
    """Latest completed_at among the given jobs."""
    stamps = [parse_time(job.get("completed_at")) for job in jobs]
    stamps = [stamp for stamp in stamps if stamp is not None]
    return max(stamps) if stamps else None


def earliest_start(jobs):
    """Earliest started_at among the given jobs."""
    stamps = [parse_time(job.get("started_at")) for job in jobs]
    stamps = [stamp for stamp in stamps if stamp is not None]
    return min(stamps) if stamps else None


def run_end(run, jobs):
    """Run end timestamp and the field it came from."""
    stamp = latest_completion(jobs)
    if stamp is not None:
        return stamp, "job_completed_at"
    stamp = parse_time(run.get("updated_at"))
    if stamp is not None:
        return stamp, "updated_at"
    return None, "unknown"


def job_duration(job):
    """Job execution span in seconds."""
    return seconds_between(parse_time(job.get("started_at")), parse_time(job.get("completed_at")))


def job_queue_wait(job):
    """Job queue span in seconds, or None when the API timestamps disagree."""
    created = parse_time(job.get("created_at"))
    started = parse_time(job.get("started_at"))
    if created is None or started is None or started < created:
        return None
    return (started - created).total_seconds()


def run_metrics(runs):
    """Workflow-level metrics over a list of eligible runs."""
    wall = []
    queue = []
    attempt_one_span = []
    localization = []
    attempt_one_localization = []
    missing = {"wall_clock": 0, "queue_wait": 0}
    queue_excluded = 0
    end_sources = {}
    success = 0
    failure = 0
    reruns = 0
    extra_attempts = 0
    first_attempt_known = 0
    first_attempt_failed = 0
    first_attempt_unknown = 0
    recovered = 0
    localization_missing = 0
    attempt_one_localization_missing = 0

    for run in runs:
        kind = classify_run(run)
        attempt = attempt_of(run)
        latest = jobs_for_attempt(run, attempt)
        start = parse_time(run.get("run_started_at"))
        end, source = run_end(run, latest)
        end_sources[source] = end_sources.get(source, 0) + 1
        span = seconds_between(start, end)
        if span is None:
            missing["wall_clock"] += 1
        else:
            wall.append(span)

        if attempt in (None, 1):
            wait = seconds_between(parse_time(run.get("created_at")), start)
            if wait is None:
                missing["queue_wait"] += 1
            else:
                queue.append(wait)
        else:
            queue_excluded += 1

        if kind == "success":
            success += 1
        elif kind == "failure":
            failure += 1
        if attempt is not None and attempt > 1:
            reruns += 1
            extra_attempts += attempt - 1

        first_jobs = attempt_one_jobs(run)
        if not first_jobs:
            first_attempt_unknown += 1
        else:
            first_attempt_known += 1
            first_failed = failed_jobs(first_jobs)
            if first_failed:
                first_attempt_failed += 1
                if kind == "success":
                    recovered += 1
            first_start = earliest_start(first_jobs)
            first_end = latest_completion(first_jobs)
            first_span = seconds_between(first_start, first_end)
            if first_span is not None:
                attempt_one_span.append(first_span)
            if first_failed:
                failed_at = earliest_completion(first_failed)
                local = seconds_between(first_start, failed_at)
                if local is None:
                    attempt_one_localization_missing += 1
                else:
                    attempt_one_localization.append(local)

        if kind == "failure":
            failed = failed_jobs(latest)
            local = seconds_between(start, earliest_completion(failed)) if failed else None
            if local is None:
                localization_missing += 1
            else:
                localization.append(local)

    return {
        "runs": {"n": len(runs), "success": success, "failure": failure},
        "success_rate": ratio(success, len(runs)),
        "rerun_rate": dict(ratio(reruns, len(runs)), extra_attempts=extra_attempts),
        "first_attempt_failure_rate": ratio(first_attempt_failed, first_attempt_known,
                                            missing=first_attempt_unknown),
        "flaky_recovered": ratio(recovered, first_attempt_known, missing=first_attempt_unknown),
        "wall_clock_seconds": summarize(wall, missing=missing["wall_clock"]),
        "queue_wait_seconds": summarize(queue, missing=missing["queue_wait"] + queue_excluded),
        "queue_wait_excluded_reruns": queue_excluded,
        "attempt_one_execution_seconds": summarize(attempt_one_span, missing=first_attempt_unknown),
        "first_failure_localization_seconds": summarize(localization,
                                                         missing=localization_missing,
                                                         allow_empty=True),
        "first_attempt_failure_localization_seconds": summarize(
            attempt_one_localization, missing=attempt_one_localization_missing, allow_empty=True),
        "run_end_source": end_sources,
    }


def new_job_bucket():
    """Mutable accumulator for one job name."""
    return {
        "n": 0,
        "durations": [],
        "missing_duration": 0,
        "queue": [],
        "queue_excluded": 0,
        "failures": 0,
        "first_n": 0,
        "first_failures": 0,
    }


def job_metrics(runs):
    """Per job name metrics over the latest attempt and over attempt 1."""
    buckets = {}
    for run in runs:
        latest = jobs_for_attempt(run, attempt_of(run))
        for job in latest:
            name = str(job.get("name") or "unknown")
            bucket = buckets.setdefault(name, new_job_bucket())
            bucket["n"] += 1
            span = job_duration(job)
            if span is None:
                bucket["missing_duration"] += 1
            else:
                bucket["durations"].append(span)
            if job.get("conclusion") in FAILURE_CONCLUSIONS:
                bucket["failures"] += 1
            if job.get("run_attempt") in (None, 1):
                wait = job_queue_wait(job)
                if wait is None:
                    bucket["queue_excluded"] += 1
                else:
                    bucket["queue"].append(wait)
            else:
                bucket["queue_excluded"] += 1
        for job in attempt_one_jobs(run):
            name = str(job.get("name") or "unknown")
            bucket = buckets.setdefault(name, new_job_bucket())
            bucket["first_n"] += 1
            if job.get("conclusion") in FAILURE_CONCLUSIONS:
                bucket["first_failures"] += 1

    rendered = {}
    for name in sorted(buckets):
        bucket = buckets[name]
        rendered[name] = {
            "runs": bucket["n"],
            "duration_seconds": summarize(bucket["durations"], missing=bucket["missing_duration"]),
            "queue_wait_seconds": summarize(bucket["queue"], missing=bucket["queue_excluded"]),
            "failure_rate": ratio(bucket["failures"], bucket["n"]),
            "first_attempt_failure_rate": ratio(bucket["first_failures"], bucket["first_n"]),
        }
    return rendered


def cache_metrics(collection, sample):
    """Cache hit rate from the bounded log probe, plus repository cache inventory."""
    probe = collection.get("log_probe") if isinstance(collection.get("log_probe"), dict) else {}
    entries = collection.get("caches")
    entries = [item for item in entries if isinstance(item, dict)] if isinstance(entries, list) else []

    oldest = parse_time(sample.get("oldest_created_at"))
    newest = parse_time(sample.get("newest_created_at"))
    created_in_window = 0
    accessed_in_window = 0
    total_bytes = 0
    for entry in entries:
        size = entry.get("size_in_bytes")
        if isinstance(size, int) and not isinstance(size, bool):
            total_bytes += size
        created = parse_time(entry.get("created_at"))
        accessed = parse_time(entry.get("last_accessed_at"))
        if oldest is not None and newest is not None:
            if created is not None and oldest <= created <= newest:
                created_in_window += 1
            if accessed is not None and oldest <= accessed <= newest:
                accessed_in_window += 1

    hits = 0
    misses = 0
    probed = 0
    truncated = 0
    records = probe.get("records") if isinstance(probe.get("records"), list) else []
    for record in records:
        if not isinstance(record, dict):
            continue
        probed += 1
        if record.get("truncated"):
            truncated += 1
            continue
        hit_count = record.get("hits")
        miss_count = record.get("misses")
        if isinstance(hit_count, int) and not isinstance(hit_count, bool):
            hits += hit_count
        if isinstance(miss_count, int) and not isinstance(miss_count, bool):
            misses += miss_count

    limitations = [
        "cache lookups are only observable in job logs; without a probe the rate stays unknown",
        "hits are distinct restored keys, misses are lookup steps that restored nothing, so a "
        "partial restore through restore-keys counts as a hit",
        "logs are read up to a byte cap; truncated logs are excluded from the denominator",
        "the probe covers a bounded number of jobs, not every job of every run",
        "repository cache inventory is not a hit rate and must not be read as one",
    ]
    if not probe.get("enabled"):
        hit_rate = {"status": "unknown", "reason": "log_probe_disabled"}
    elif probed == 0:
        hit_rate = {"status": "unknown", "reason": "no_jobs_probed"}
    elif probed == truncated:
        hit_rate = {"status": "unknown", "reason": "all_probed_logs_truncated"}
    elif hits + misses == 0:
        hit_rate = {"status": "unknown", "reason": "no_cache_lookups_observed"}
    else:
        hit_rate = {
            "status": "ok",
            "n": hits + misses,
            "hits": hits,
            "misses": misses,
            "value": round(hits / (hits + misses), 6),
            "method": "bounded job log probe",
        }
    return {
        "hit_rate": hit_rate,
        "probe": {
            "enabled": bool(probe.get("enabled")),
            "jobs_probed": probed,
            "jobs_truncated": truncated,
            "bytes_cap": probe.get("bytes_cap"),
        },
        "inventory": {
            "entries": len(entries),
            "total_bytes": total_bytes,
            "created_in_window": created_in_window,
            "accessed_in_window": accessed_in_window,
            "note": "inventory counts repository cache entries; it is not a hit rate",
        },
        "limitations": limitations,
    }


def required_metric_gaps(overall):
    """Required metrics that could not be produced from the collected data."""
    gaps = []
    for name in ("wall_clock_seconds", "queue_wait_seconds", "success_rate", "rerun_rate"):
        block = overall.get(name)
        if not isinstance(block, dict) or block.get("status") != "ok":
            gaps.append({"metric": name,
                         "reason": (block or {}).get("reason", "missing") if isinstance(block, dict)
                         else "missing"})
    return gaps


def build_report(collection, window):
    """Compute the full report from a collection payload. No I/O."""
    if not isinstance(collection, dict):
        raise UsageError("collection-not-an-object")
    runs = collection.get("runs")
    if not isinstance(runs, list):
        raise UsageError("collection-missing-runs")

    selection = select_runs([run for run in runs if isinstance(run, dict)], window)
    selected = selection["selected"]
    overall = run_metrics(selected)
    workflows = {}
    for name in sorted({str(run.get("name") or "unknown") for run in selected}):
        workflows[name] = run_metrics([run for run in selected
                                       if str(run.get("name") or "unknown") == name])

    sample = {
        "window_requested": window,
        "minimum_window": MINIMUM_WINDOW,
        "eligible_runs": len(selected),
        "eligible_available": selection["eligible_total"],
        "outside_window": selection["outside_window"],
        "runs_in_collection": len(runs),
        "oldest_created_at": selection["oldest_created_at"],
        "newest_created_at": selection["newest_created_at"],
        "excluded": selection["excluded"],
        "excluded_conclusions": selection["excluded_conclusions"],
    }
    gaps = required_metric_gaps(overall)
    if len(selected) < window:
        status = "insufficient_samples"
    elif window < MINIMUM_WINDOW:
        status = "insufficient_samples"
    elif gaps:
        status = "missing_metrics"
    else:
        status = "ok"

    unknown = list(gaps)
    cache = cache_metrics(collection, sample)
    if cache["hit_rate"].get("status") != "ok":
        unknown.append({"metric": "cache_hit_rate",
                        "reason": cache["hit_rate"].get("reason", "unknown")})
    notes = [
        "advisory report only: no workflow, branch protection or required check was changed",
        "a re-run keeps the original created_at, so queue wait is reported for attempt 1 only",
        "reused jobs in a later attempt keep attempt 1 timestamps; durations stay valid, "
        "job queue wait does not",
        "cache hit rate stays unknown unless a bounded job log probe was run",
    ]
    if len(workflows) > 1:
        notes.append("window spans %d workflows; pass --workflow to isolate one" % len(workflows))

    return {
        "schema": SCHEMA_REPORT,
        "status": status,
        "kr33_window_satisfied": window >= MINIMUM_WINDOW and len(selected) >= window,
        "source": collection.get("source") or "unknown",
        "repo": collection.get("repo"),
        "branch": collection.get("branch"),
        "workflow": collection.get("workflow"),
        "collected_at": collection.get("collected_at"),
        "sample": sample,
        "methods": METHODS,
        "overall": overall,
        "workflows": workflows,
        "jobs": job_metrics(selected),
        "cache": cache,
        "unknown_metrics": unknown,
        "notes": notes,
    }


def find_secret(text):
    """Name of the first secret-looking rule that matches, or None."""
    for name, pattern in SECRET_RULES:
        if pattern.search(text):
            return name
    return None


def guard(text):
    """Fail closed when the rendered report looks like it carries a credential."""
    rule = find_secret(text)
    if rule is not None:
        raise GuardError("secret-guard:" + rule)


def count_cache_lookups(text):
    """Count distinct restored keys and empty lookups in bounded log text."""
    hits = set()
    misses = 0
    for line in text.splitlines():
        for pattern in HIT_MARKERS:
            match = pattern.search(line)
            if match:
                hits.add(match.group(1))
        if MISS_MARKER.search(line):
            misses += 1
    return len(hits), misses


def gh_call(argv, timeout=180, stdout=None):
    """Run `gh` without a console window and never echo its stderr."""
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        completed = subprocess.run(
            ["gh", *argv], timeout=timeout,
            stdout=subprocess.PIPE if stdout is None else stdout,
            stderr=subprocess.PIPE, creationflags=flags)
    except FileNotFoundError:
        raise CollectError("gh-missing") from None
    except (OSError, subprocess.SubprocessError):
        raise CollectError("gh-failed") from None
    if completed.returncode != 0:
        stderr = (completed.stderr or b"").decode("utf-8", errors="replace").lower()
        if "not logged" in stderr or "authentication" in stderr or "gh auth login" in stderr:
            raise CollectError("gh-unauthenticated")
        raise CollectError("gh-exit-%d" % completed.returncode)
    return completed.stdout or b""


def gh_json(path, params=None):
    """GET a REST path through `gh api` and decode JSON."""
    query = urlencode(params or {})
    argv = ["api", path + ("?" + query if query else "")]
    raw = gh_call(argv)
    try:
        return json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeError):
        raise CollectError("gh-json") from None


def project(record, fields):
    """Keep only whitelisted fields so payloads cannot leak into the report."""
    return {field: record.get(field) for field in fields if field in record}


def resolve_repo(explicit):
    """Repository slug from the argument, else from the current checkout."""
    if explicit:
        if not re.fullmatch(r"[A-Za-z0-9._-]+/[A-Za-z0-9._-]+", explicit):
            raise UsageError("repo-format")
        return explicit
    raw = gh_call(["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"])
    slug = raw.decode("utf-8", errors="replace").strip()
    if not re.fullmatch(r"[A-Za-z0-9._-]+/[A-Za-z0-9._-]+", slug):
        raise CollectError("repo-unresolved")
    return slug


def fetch_runs(repo, workflow, branch, window):
    """Fetch run pages until the window is satisfiable or the page bound is hit."""
    base = ("repos/%s/actions/workflows/%s/runs" % (repo, workflow) if workflow
            else "repos/%s/actions/runs" % repo)
    collected = []
    pages = 0
    while pages < MAX_PAGES:
        pages += 1
        data = gh_json(base, {"branch": branch, "per_page": PAGE_SIZE, "page": pages})
        runs = data.get("workflow_runs")
        if not isinstance(runs, list):
            raise CollectError("runs-shape")
        collected.extend(project(run, RUN_FIELDS) for run in runs if isinstance(run, dict))
        if len(runs) < PAGE_SIZE:
            break
        if len([run for run in collected
                if classify_run(run) in ("success", "failure") and run_stamp(run) is not None]) >= window:
            break
    return collected, pages


def fetch_jobs(repo, run_id):
    """Fetch every attempt's jobs for one run, bounded to three pages."""
    collected = []
    pages = 0
    total = None
    while pages < 3:
        pages += 1
        data = gh_json("repos/%s/actions/runs/%s/jobs" % (repo, run_id),
                       {"filter": "all", "per_page": PAGE_SIZE, "page": pages})
        jobs = data.get("jobs")
        if not isinstance(jobs, list):
            raise CollectError("jobs-shape")
        collected.extend(project(job, JOB_FIELDS) for job in jobs if isinstance(job, dict))
        total = data.get("total_count") if isinstance(data.get("total_count"), int) else total
        if len(jobs) < PAGE_SIZE:
            break
        if total is not None and len(collected) >= total:
            break
    return collected


def fetch_caches(repo):
    """Fetch repository cache entries, bounded to three pages."""
    collected = []
    pages = 0
    while pages < 3:
        pages += 1
        data = gh_json("repos/%s/actions/caches" % repo, {"per_page": PAGE_SIZE, "page": pages})
        entries = data.get("actions_caches")
        if not isinstance(entries, list):
            raise CollectError("caches-shape")
        collected.extend(project(entry, CACHE_FIELDS) for entry in entries if isinstance(entry, dict))
        if len(entries) < PAGE_SIZE:
            break
    return collected


def probe_job_log(repo, job_id, cap):
    """Read one job log up to a byte cap and count cache lookups. Text is never kept."""
    with tempfile.TemporaryDirectory(prefix="ci-metrics-log-") as scratch:
        target = Path(scratch) / "job.log"
        with open(target, "wb") as handle:
            gh_call(["api", "--allow-escape-sequences",
                     "repos/%s/actions/jobs/%s/logs" % (repo, job_id)], stdout=handle)
        size = target.stat().st_size
        with open(target, "rb") as handle:
            blob = handle.read(cap)
    hits, misses = count_cache_lookups(blob.decode("utf-8", errors="replace"))
    return {"job_id": job_id, "hits": hits, "misses": misses,
            "truncated": size > cap, "bytes": size}


def probe_jobs(repo, runs, limit, cap):
    """Probe a deterministic, bounded set of latest-attempt jobs."""
    records = []
    for run in runs:
        if len(records) >= limit:
            break
        for job in sorted(jobs_for_attempt(run, attempt_of(run)),
                          key=lambda item: str(item.get("name") or "")):
            if len(records) >= limit:
                break
            job_id = job.get("id")
            if not isinstance(job_id, int) or isinstance(job_id, bool):
                continue
            try:
                records.append(probe_job_log(repo, job_id, cap))
            except CollectError:
                continue
    return records


def collect(args):
    """Build a collection payload from the API. Read-only."""
    repo = resolve_repo(args.repo)
    runs, pages = fetch_runs(repo, args.workflow, args.branch, args.window)
    selection = select_runs(runs, args.window)
    for run in selection["selected"]:
        run_id = run.get("id")
        if isinstance(run_id, int) and not isinstance(run_id, bool):
            run["jobs"] = fetch_jobs(repo, run_id)
            run["jobs_source"] = "filter=all"
        else:
            run["jobs"] = []
            run["jobs_source"] = "missing"
    probe_records = []
    if args.log_jobs > 0:
        probe_records = probe_jobs(repo, selection["selected"], args.log_jobs, args.log_bytes)
    return {
        "schema": SCHEMA_COLLECTION,
        "source": "gh-api",
        "repo": repo,
        "branch": args.branch,
        "workflow": args.workflow,
        "window": args.window,
        "collected_at": datetime.now(timezone.utc).isoformat(),
        "run_pages_fetched": pages,
        "runs": runs,
        "caches": fetch_caches(repo),
        "log_probe": {
            "enabled": args.log_jobs > 0,
            "bytes_cap": args.log_bytes,
            "records": probe_records,
        },
    }


def load_collection(path, source):
    """Read a saved collection file without touching the network."""
    try:
        payload = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, UnicodeError, ValueError):
        raise UsageError("input-unreadable") from None
    if not isinstance(payload, dict) or payload.get("schema") != SCHEMA_COLLECTION:
        raise UsageError("input-schema")
    payload["source"] = source
    return payload


def render_json(report):
    """Deterministic JSON rendering."""
    return json.dumps(report, ensure_ascii=False, indent=2, sort_keys=True)


def block_line(name, block):
    """One markdown row for a metric block."""
    if not isinstance(block, dict):
        return "| %s | unknown | - | - | - |" % name
    status = block.get("status")
    if status == "ok" and "p50" in block:
        return "| %s | ok | %s | %s | %s |" % (name, block.get("n"), block.get("p50"),
                                               block.get("p95"))
    if status == "ok" and "value" in block:
        return "| %s | ok | %s | %s | - |" % (name, block.get("n"), block.get("value"))
    return "| %s | %s | %s | - | - |" % (name, status, block.get("n", 0))


def render_markdown(report):
    """Compact markdown rendering of the same report payload."""
    sample = report["sample"]
    overall = report["overall"]
    lines = [
        "# CI metrics report",
        "",
        "- status: `%s`" % report["status"],
        "- repo: `%s` branch `%s` workflow `%s`" % (report.get("repo"), report.get("branch"),
                                                     report.get("workflow") or "all"),
        "- source: `%s` collected_at `%s`" % (report.get("source"), report.get("collected_at")),
        "- window requested `%s`, eligible runs `%s`, kr33 window satisfied `%s`"
        % (sample["window_requested"], sample["eligible_runs"], report["kr33_window_satisfied"]),
        "- sample range: `%s` .. `%s`" % (sample["oldest_created_at"], sample["newest_created_at"]),
        "- excluded: `%s`" % json.dumps(sample["excluded"], sort_keys=True),
        "",
        "## Overall",
        "",
        "| metric | status | n | p50 or value | p95 |",
        "| --- | --- | ---: | ---: | ---: |",
        block_line("wall_clock_seconds", overall["wall_clock_seconds"]),
        block_line("queue_wait_seconds", overall["queue_wait_seconds"]),
        block_line("attempt_one_execution_seconds", overall["attempt_one_execution_seconds"]),
        block_line("success_rate", overall["success_rate"]),
        block_line("rerun_rate", overall["rerun_rate"]),
        block_line("first_attempt_failure_rate", overall["first_attempt_failure_rate"]),
        block_line("flaky_recovered", overall["flaky_recovered"]),
        block_line("first_failure_localization_seconds",
                   overall["first_failure_localization_seconds"]),
        block_line("first_attempt_failure_localization_seconds",
                   overall["first_attempt_failure_localization_seconds"]),
        "",
        "## Jobs",
        "",
        "| job | runs | duration p50 | duration p95 | failure rate | first attempt failure rate |",
        "| --- | ---: | ---: | ---: | ---: | ---: |",
    ]
    for name, block in report["jobs"].items():
        duration = block["duration_seconds"]
        lines.append("| %s | %s | %s | %s | %s | %s |" % (
            name, block["runs"], duration.get("p50", "-"), duration.get("p95", "-"),
            block["failure_rate"].get("value", "-"),
            block["first_attempt_failure_rate"].get("value", "-")))
    cache = report["cache"]
    lines.extend([
        "",
        "## Cache",
        "",
        "- hit rate: `%s`" % json.dumps(cache["hit_rate"], sort_keys=True),
        "- probe: `%s`" % json.dumps(cache["probe"], sort_keys=True),
        "- inventory: `%s`" % json.dumps(cache["inventory"], sort_keys=True),
        "",
        "## Unknown metrics",
        "",
    ])
    if report["unknown_metrics"]:
        lines.extend("- `%s`: %s" % (item["metric"], item["reason"])
                     for item in report["unknown_metrics"])
    else:
        lines.append("- none")
    lines.append("")
    return "\n".join(lines)


def write_evidence(out_dir, collection, report, rendered, fmt, repo_root):
    """Write evidence outside the repository. Refuses to write into the checkout."""
    target = Path(out_dir).expanduser()
    resolved = target.resolve()
    root = Path(repo_root).resolve()
    if resolved == root or root in resolved.parents:
        raise UsageError("out-inside-repository")
    collection_text = render_json(collection)
    guard(collection_text)
    resolved.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    paths = []
    collection_path = resolved / ("ci-metrics-collection-%s.json" % stamp)
    collection_path.write_text(collection_text, encoding="utf-8")
    paths.append(collection_path)
    suffix = "md" if fmt == "md" else "json"
    report_path = resolved / ("ci-metrics-report-%s.%s" % (stamp, suffix))
    report_path.write_text(rendered, encoding="utf-8")
    paths.append(report_path)
    return paths


def build_parser():
    """Command line surface. The reserved KR3.3 command uses the defaults."""
    parser = argparse.ArgumentParser(
        description="Read-only CI timing, rerun, first-failure and cache measurement")
    parser.add_argument("--window", type=int, default=MINIMUM_WINDOW,
                        help="number of most recent eligible runs to measure (default 20)")
    parser.add_argument("--format", choices=("json", "md"), default="json")
    parser.add_argument("--repo", help="owner/name; defaults to the current checkout")
    parser.add_argument("--branch", default="main")
    parser.add_argument("--workflow", help="workflow file name or id; defaults to all workflows")
    parser.add_argument("--out", help="evidence directory, must be outside the repository")
    parser.add_argument("--analyze", action="store_true",
                        help="recompute from --in without network access")
    parser.add_argument("--in", dest="source_path", help="saved collection file for --analyze")
    parser.add_argument("--fixture", help="synthetic collection file, never touches the network")
    parser.add_argument("--log-jobs", type=int, default=0,
                        help="bounded number of job logs to probe for cache lookups")
    parser.add_argument("--log-bytes", type=int, default=DEFAULT_LOG_BYTES,
                        help="per job log byte cap for the cache probe")
    return parser


def main(argv=None):
    """Entry point returning the process exit code."""
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.window < 1:
            raise UsageError("window")
        if args.log_jobs < 0 or args.log_bytes < 1:
            raise UsageError("log-bounds")
        offline = bool(args.analyze or args.fixture)
        if args.analyze and not args.source_path:
            raise UsageError("analyze-needs-in")
        if args.fixture and (args.source_path or args.analyze):
            raise UsageError("fixture-and-in")
        if offline and args.log_jobs:
            raise UsageError("offline-cannot-probe")

        if args.fixture:
            collection = load_collection(args.fixture, "fixture")
        elif args.analyze:
            collection = load_collection(args.source_path, "file")
        else:
            collection = collect(args)

        report = build_report(collection, args.window)
        rendered = render_markdown(report) if args.format == "md" else render_json(report)
        guard(rendered)
        if args.out:
            write_evidence(args.out, collection, report, rendered, args.format,
                           Path(__file__).resolve().parents[1])
        print(rendered)
        return 0 if report["status"] == "ok" else 1
    except UsageError as exc:
        print("ci-metrics: error: %s" % exc, file=sys.stderr)
        return 2
    except CollectError as exc:
        print("ci-metrics: error: %s" % exc, file=sys.stderr)
        return 2
    except GuardError as exc:
        print("ci-metrics: error: %s" % exc, file=sys.stderr)
        return 2
    except (OSError, UnicodeError):
        print("ci-metrics: error: environment", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
