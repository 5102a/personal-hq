#!/usr/bin/env python3
"""Read-only open-source hygiene scanner. Never echoes matched secret text."""

from __future__ import annotations

import argparse
import json
import re
import subprocess
from pathlib import Path

SECRET_RULES = (
    ("secret-openai-like", re.compile(r"\b" + r"sk-" + r"[A-Za-z0-9_-]{20,}\b")),
    ("secret-github-pat", re.compile(r"\b(?:gh" + r"p_|gh" + r"o_|github_" + r"pat_)[A-Za-z0-9_]{20,}\b")),
    ("secret-google-api", re.compile(r"\bAI" + r"za[0-9A-Za-z_-]{35}\b")),
    ("secret-aws-key", re.compile(r"\bAK" + r"IA[0-9A-Z]{16}\b")),
    ("secret-private-key", re.compile(r"-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE " + r"KEY-----")),
)

PRIVACY_RULES = (
    ("win-user-path", re.compile(r"[A-Za-z]:\\Users\\(?!<|your-|user\b|runneradmin\b)[A-Za-z0-9._-]+", re.I)),
    ("win-user-path-posix", re.compile(r"[A-Za-z]:/Users/(?!<|your-|user\b|runneradmin\b)[A-Za-z0-9._-]+", re.I)),
    ("macos-user-path", re.compile(r"(?<![A-Za-z0-9_])/Users/(?!<|your-|user\b|runner\b)[A-Za-z0-9._-]+")),
    ("private-lan-ip", re.compile(r"\b(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3})\b")),
    ("personal-email", re.compile(r"\b[A-Za-z0-9._%+-]+@(?:qq|gmail|hotmail|outlook|163|126)\.com\b", re.I)),
)

FORBIDDEN_TRACKED_PATTERNS = (
    re.compile(r"^inbox/daily/.+\.md$"),
    re.compile(r"^inbox/collect/"),
    re.compile(r"^inbox/staging/(?!\.gitkeep$)"),
    re.compile(r"^ledger/.+\.jsonl$"),
    re.compile(r"^ledger/publishing-accounts\."),
    re.compile(r"^ledger/resources-(?:inventory\.md|snapshot\.json)$"),
    re.compile(r"^reviews/.+\.md$"),
    re.compile(r"^apps/[^/]+/runs/"),
    re.compile(r"(?:^|/)\.env(?:\..+)?$"),
    re.compile(r"\.local\.[^/]+$"),
)

REQUIRED_ROOT_GOVERNANCE = (
    "LICENSE",
    "NOTICE",
    "SECURITY.md",
    "CODE_OF_CONDUCT.md",
    "CONTRIBUTING.md",
)

REQUIRED_APP_FILES = (
    "apps/software-factory/LICENSE",
    "apps/software-factory/NOTICE",
    "apps/software-factory/package.json",
)

SKIP_SUFFIXES = {
    ".png", ".jpg", ".jpeg", ".webp", ".gif", ".ico", ".pdf",
    ".zip", ".gz", ".tgz", ".7z", ".mp4", ".mp3", ".wav", ".lock",
}


def list_files(root: Path) -> tuple[list[str], str]:
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    proc = subprocess.run(
        ["git", "--no-optional-locks", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        cwd=str(root),
        capture_output=True,
        creationflags=flags,
        timeout=30,
    )
    if proc.returncode == 0:
        entries = [
            item.decode("utf-8", errors="surrogateescape")
            for item in proc.stdout.split(b"\x00")
            if item
        ]
        return sorted(set(entries)), "git-tracked-and-unignored"
    entries = []
    for path in root.rglob("*"):
        if not path.is_file():
            continue
        rel = path.relative_to(root).as_posix()
        if any(part in {".git", "node_modules", "dist", "runs", "__pycache__"} for part in path.parts):
            continue
        entries.append(rel)
    return sorted(entries), "filesystem-walk"


def scan_repo(root: Path, require_root_governance: bool) -> dict[str, object]:
    files, source_mode = list_files(root)
    findings: list[dict[str, object]] = []
    scanned_count = 0

    for rel in files:
        full = root / rel
        if not full.exists():
            continue
        if any(pattern.search(rel) for pattern in FORBIDDEN_TRACKED_PATTERNS):
            findings.append({"file": rel, "line": 0, "rule": "forbidden-private-path"})
            continue

        if not full.is_file() or full.is_symlink():
            continue
        if full.suffix.lower() in SKIP_SUFFIXES:
            continue
        if full.stat().st_size > 2 * 1024 * 1024:
            continue
        try:
            content = full.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue

        scanned_count += 1
        for line_no, line in enumerate(content.splitlines(), 1):
            for rule_name, pattern in SECRET_RULES:
                if pattern.search(line):
                    findings.append({"file": rel, "line": line_no, "rule": rule_name})
            for rule_name, pattern in PRIVACY_RULES:
                if pattern.search(line):
                    findings.append({"file": rel, "line": line_no, "rule": rule_name})

    for required in REQUIRED_APP_FILES:
        if not (root / required).is_file():
            findings.append({"file": required, "line": 0, "rule": "missing-required-app-file"})

    if require_root_governance:
        for required in REQUIRED_ROOT_GOVERNANCE:
            if not (root / required).is_file():
                findings.append({"file": required, "line": 0, "rule": "missing-root-governance-file"})

    return {
        "status": "pass" if not findings else "fail",
        "scope": source_mode,
        "scanned_files": scanned_count,
        "finding_count": len(findings),
        "findings": findings,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("repo_root", type=Path, default=Path("."), nargs="?")
    parser.add_argument(
        "--require-root-governance",
        action="store_true",
        help="Also verify LICENSE, NOTICE, SECURITY.md, CODE_OF_CONDUCT.md, and CONTRIBUTING.md at repo root.",
    )
    args = parser.parse_args()
    root = args.repo_root.resolve()
    if not root.is_dir():
        print(json.dumps({"status": "fail", "error": "repo_root is not a directory"}))
        return 2
    report = scan_repo(root, require_root_governance=args.require_root_governance)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["status"] == "pass" else 1


if __name__ == "__main__":
    raise SystemExit(main())
