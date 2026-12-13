#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""Personal HQ - git worktree read-only audit (no delete, no checkout, no branch change).

Usage:
    python -X utf8 scripts/audit_worktrees.py --repo /path/to/git-repo --out out.json

Notes:
  * Every git call uses --no-optional-locks so the index is never refreshed/written.
  * Per worktree: branch/detached, dirty count, ahead/behind vs base, merged?, disk size.
  * Also finds wt-* directories on disk that are NOT registered, and checks .git validity.
"""

import argparse
import json
import os
import subprocess
import sys
import time

GIT = ["git", "--no-optional-locks"]


def run(args, cwd=None, timeout=180):
    try:
        p = subprocess.run(
            GIT + args,
            cwd=cwd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
        )
        return p.returncode, p.stdout, p.stderr
    except subprocess.TimeoutExpired:
        return 124, "", "timeout"
    except Exception as exc:  # noqa: BLE001
        return 1, "", "%s: %s" % (type(exc).__name__, exc)


def parse_worktrees(repo):
    code, out, err = run(["worktree", "list", "--porcelain"], cwd=repo)
    if code != 0:
        raise SystemExit("git worktree list failed: %s" % err.strip())
    blocks, cur = [], {}
    for line in out.splitlines():
        if not line.strip():
            if cur:
                blocks.append(cur)
                cur = {}
            continue
        if " " in line:
            key, val = line.split(" ", 1)
        else:
            key, val = line, ""
        if key == "worktree":
            if cur:
                blocks.append(cur)
            cur = {"path": val}
        elif key == "HEAD":
            cur["head"] = val
        elif key == "branch":
            cur["branch"] = val.replace("refs/heads/", "")
        elif key == "detached":
            cur["detached"] = True
        elif key == "prunable":
            cur["prunable"] = True
        elif key == "bare":
            cur["bare"] = True
    if cur:
        blocks.append(cur)
    return blocks


def dir_size(path):
    total = 0
    files = 0
    stack = [path]
    while stack:
        d = stack.pop()
        try:
            entries = list(os.scandir(d))
        except OSError:
            continue
        for e in entries:
            try:
                st = e.stat(follow_symlinks=False)
            except OSError:
                continue
            attr = getattr(st, "st_file_attributes", 0)
            if e.is_dir(follow_symlinks=False):
                if e.is_symlink() or (attr & 0x400):
                    continue
                stack.append(e.path)
            else:
                total += st.st_size
                files += 1
    return total, files


def inspect_worktree(repo, wt, base="main"):
    path = wt["path"]
    info = {
        "path": path,
        "name": os.path.basename(path.rstrip("\\/")),
        "branch": wt.get("branch"),
        "detached": bool(wt.get("detached")),
        "prunable": bool(wt.get("prunable")),
        "head": wt.get("head"),
        "exists": os.path.isdir(path),
    }
    if not info["exists"]:
        return info

    code, out, err = run(["status", "--porcelain"], cwd=path)
    if code == 0:
        lines = [ln for ln in out.splitlines() if ln.strip()]
        info["dirty_count"] = len(lines)
        info["dirty_untracked"] = sum(1 for ln in lines if ln.startswith("??"))
        info["dirty_tracked"] = info["dirty_count"] - info["dirty_untracked"]
        info["dirty_sample"] = lines[:5]
    else:
        info["dirty_count"] = None
        info["status_error"] = err.strip()[:200]

    code, out, err = run(["rev-list", "--left-right", "--count", "%s...HEAD" % base], cwd=path)
    if code == 0 and out.strip():
        behind, ahead = out.split()
        info["behind_base"] = int(behind)
        info["ahead_base"] = int(ahead)
    else:
        info["behind_base"] = None
        info["ahead_base"] = None

    code, _, _ = run(["merge-base", "--is-ancestor", "HEAD", base], cwd=path)
    info["merged_into_base"] = code == 0

    code, _, _ = run(["rev-parse", "--verify", "--quiet", "origin/main"], cwd=path)
    if code == 0:
        code2, _, _ = run(["merge-base", "--is-ancestor", "HEAD", "origin/main"], cwd=path)
        info["merged_into_origin_main"] = code2 == 0
    else:
        info["merged_into_origin_main"] = None

    bytes_total, files = dir_size(path)
    info["size_bytes"] = bytes_total
    info["size_gb"] = round(bytes_total / 1024 ** 3, 2)
    info["file_count"] = files
    return info


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--base", default="main")
    ap.add_argument("--scan-root", default=r"D:\AILab")
    args = ap.parse_args()

    t0 = time.time()
    blocks = parse_worktrees(args.repo)
    registered = {os.path.normcase(os.path.normpath(b["path"])) for b in blocks}

    wt_registered = [
        b for b in blocks
        if os.path.basename(b["path"].rstrip("\\/")).lower().startswith("wt-")
    ]
    other = [b for b in blocks if b not in wt_registered]

    results = [inspect_worktree(args.repo, b, args.base) for b in wt_registered]

    orphans = []
    if os.path.isdir(args.scan_root):
        for entry in sorted(os.scandir(args.scan_root), key=lambda e: e.name.lower()):
            if not entry.is_dir(follow_symlinks=False):
                continue
            if not entry.name.lower().startswith("wt-"):
                continue
            if os.path.normcase(os.path.normpath(entry.path)) in registered:
                continue
            item = {"path": entry.path, "name": entry.name}
            gitpath = os.path.join(entry.path, ".git")
            item["has_git"] = os.path.exists(gitpath)
            if item["has_git"]:
                code, out, _ = run(["rev-parse", "--abbrev-ref", "HEAD"], cwd=entry.path)
                item["branch_or_head"] = out.strip() if code == 0 else None
                code, out, _ = run(["rev-parse", "HEAD"], cwd=entry.path)
                head = out.strip() if code == 0 else None
                item["head"] = head
                if head:
                    code, _, _ = run(["cat-file", "-e", head + "^{commit}"], cwd=args.repo)
                    item["head_in_main_repo"] = code == 0
                code, out, _ = run(["status", "--porcelain"], cwd=entry.path)
                item["dirty_count"] = (
                    len([ln for ln in out.splitlines() if ln.strip()]) if code == 0 else None
                )
            b, f = dir_size(entry.path)
            item["size_bytes"] = b
            item["size_gb"] = round(b / 1024 ** 3, 2)
            item["file_count"] = f
            orphans.append(item)

    payload = {
        "repo": args.repo,
        "base": args.base,
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "counts": {
            "worktrees_registered_total": len(blocks),
            "wt_star_registered": len(wt_registered),
            "other_registered": len(other),
            "prunable": sum(1 for b in blocks if b.get("prunable")),
            "orphan_dirs": len(orphans),
        },
        "worktrees": results,
        "other_worktrees": [
            {
                "path": b["path"],
                "branch": b.get("branch"),
                "detached": bool(b.get("detached")),
                "prunable": bool(b.get("prunable")),
                "exists": os.path.isdir(b["path"]),
            }
            for b in other
        ],
        "orphans": orphans,
        "elapsed_sec": round(time.time() - t0, 1),
    }

    outdir = os.path.dirname(args.out)
    if outdir:
        os.makedirs(outdir, exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2)

    print(json.dumps(payload["counts"], ensure_ascii=False))
    print("out:", args.out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
