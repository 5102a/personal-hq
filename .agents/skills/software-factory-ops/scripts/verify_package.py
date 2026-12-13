#!/usr/bin/env python3
"""Pack @5102a/software-factory and verify consumer install in an isolated directory."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

REQUIRED_ENTRIES = (
    "package/package.json",
    "package/README.md",
    "package/LICENSE",
    "package/NOTICE",
    "package/dist/src/cli.js",
    "package/dist/src/kernel/index.js",
    "package/dist/src/server/index.js",
    "package/dist/src/mcp/index.js",
    "package/web/index.html",
    "package/web/app.js",
    "package/web/styles.css",
)

FORBIDDEN_PREFIXES = (
    "package/runs/",
    "package/node_modules/",
    "package/dist/tests/",
    "package/tests/",
)

FORBIDDEN_SUBSTRINGS = (
    ".env",
    "daemon.json",
    "agent-hub.json",
    ".secret",
    ".key",
    ".pem",
)


def run_cmd(argv: list[str], cwd: Path, timeout: int = 180) -> subprocess.CompletedProcess[str]:
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    return subprocess.run(
        argv,
        cwd=str(cwd),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        creationflags=flags,
    )


def find_executable(name: str) -> str:
    if sys.platform == "win32":
        for candidate in (f"{name}.cmd", f"{name}.exe", name):
            found = shutil.which(candidate)
            if found:
                return found
    found = shutil.which(name)
    if not found:
        raise RuntimeError(f"Required executable not found in PATH: {name}")
    return found


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def verify_tarball_entries(tarball: Path) -> tuple[list[str], list[str]]:
    with tarfile.open(tarball, "r:gz") as archive:
        names = [member.name for member in archive.getmembers() if member.isfile()]
    missing = [entry for entry in REQUIRED_ENTRIES if entry not in names]
    forbidden = []
    for name in names:
        if name.startswith(FORBIDDEN_PREFIXES):
            forbidden.append(name)
            continue
        base = name.rsplit("/", 1)[-1].lower()
        if any(token in base for token in FORBIDDEN_SUBSTRINGS):
            forbidden.append(name)
    return missing, forbidden


def verify_package(pkg_dir: Path, keep_tarball_dir: Path | None = None) -> dict[str, object]:
    npm_bin = find_executable("npm")
    node_bin = find_executable("node")
    pkg_json = json.loads((pkg_dir / "package.json").read_text(encoding="utf-8"))
    pkg_name = str(pkg_json["name"])
    pkg_version = str(pkg_json["version"])

    with tempfile.TemporaryDirectory(prefix="sf-pack-verify-") as raw_tmp:
        tmp_dir = Path(raw_tmp)
        pack_dir = tmp_dir / "pack"
        consumer_dir = tmp_dir / "consumer"
        pack_dir.mkdir()
        consumer_dir.mkdir()

        pack_proc = run_cmd([npm_bin, "pack", "--pack-destination", str(pack_dir)], cwd=pkg_dir)
        if pack_proc.returncode != 0:
            return {
                "status": "fail",
                "stage": "npm_pack",
                "exit_code": pack_proc.returncode,
                "stderr": pack_proc.stderr[-1000:],
            }

        tarballs = sorted(pack_dir.glob("*.tgz"))
        if len(tarballs) != 1:
            return {
                "status": "fail",
                "stage": "locate_tarball",
                "found": [t.name for t in tarballs],
            }

        tarball = tarballs[0]
        missing, forbidden = verify_tarball_entries(tarball)
        if missing or forbidden:
            return {
                "status": "fail",
                "stage": "tarball_contents",
                "tarball": tarball.name,
                "missing": missing,
                "forbidden": forbidden,
            }

        (consumer_dir / "package.json").write_text(
            json.dumps({"name": "sf-consumer-smoke", "private": True, "type": "module"}, indent=2),
            encoding="utf-8",
        )
        install_proc = run_cmd(
            [npm_bin, "install", "--no-audit", "--no-fund", str(tarball)],
            cwd=consumer_dir,
            timeout=240,
        )
        if install_proc.returncode != 0:
            return {
                "status": "fail",
                "stage": "consumer_install",
                "exit_code": install_proc.returncode,
                "stderr": install_proc.stderr[-1000:],
            }

        smoke_js = (
            f"const sdk = await import({pkg_name!r} + '/sdk');\n"
            f"const srv = await import({pkg_name!r} + '/server');\n"
            f"const mcp = await import({pkg_name!r} + '/mcp');\n"
            "if (typeof sdk.createFactoryKernel !== 'function') throw new Error('missing sdk export');\n"
            "if (typeof srv.startFactoryServer !== 'function') throw new Error('missing server export');\n"
            "if (typeof mcp.startMcpStdioServer !== 'function') throw new Error('missing mcp export');\n"
            "console.log(JSON.stringify({ sdk: true, server: true, mcp: true }));\n"
        )
        smoke_proc = run_cmd([node_bin, "--input-type=module", "-e", smoke_js], cwd=consumer_dir)
        if smoke_proc.returncode != 0:
            return {
                "status": "fail",
                "stage": "subpath_imports",
                "exit_code": smoke_proc.returncode,
                "stderr": smoke_proc.stderr[-1000:],
            }

        cli_entry = consumer_dir.joinpath("node_modules", *pkg_name.split("/"), "dist", "src", "cli.js")
        cli_proc = run_cmd([node_bin, str(cli_entry), "--help"], cwd=consumer_dir)
        if cli_proc.returncode != 0:
            return {
                "status": "fail",
                "stage": "cli_help",
                "exit_code": cli_proc.returncode,
                "stderr": cli_proc.stderr[-1000:],
            }

        sf_home = tmp_dir / "sf-home-smoke"
        preset_proc = run_cmd(
            [node_bin, str(cli_entry), "preset", "list", "--home", str(sf_home)],
            cwd=consumer_dir,
        )
        if preset_proc.returncode != 0 or "software-dev" not in preset_proc.stdout:
            return {
                "status": "fail",
                "stage": "cli_preset_list",
                "exit_code": preset_proc.returncode,
                "stderr": preset_proc.stderr[-1000:],
            }

        create_proc = run_cmd(
            [
                node_bin,
                str(cli_entry),
                "factory",
                "create",
                "smoke-dev",
                "--preset",
                "minimal",
                "--default",
                "--home",
                str(sf_home),
            ],
            cwd=consumer_dir,
        )
        if create_proc.returncode != 0 or not (sf_home / "factories" / "smoke-dev" / "factory.yaml").is_file():
            return {
                "status": "fail",
                "stage": "cli_factory_create",
                "exit_code": create_proc.returncode,
                "stderr": create_proc.stderr[-1000:],
            }

        digest = sha256_file(tarball)
        size_bytes = tarball.stat().st_size
        copied_path = None
        if keep_tarball_dir is not None:
            keep_tarball_dir.mkdir(parents=True, exist_ok=True)
            dest = keep_tarball_dir / tarball.name
            shutil.copy2(tarball, dest)
            copied_path = dest.as_posix()

        return {
            "status": "pass",
            "package": pkg_name,
            "version": pkg_version,
            "tarball": tarball.name,
            "size_bytes": size_bytes,
            "sha256": digest,
            "copied_tarball": copied_path,
            "subpath_imports": {"sdk": True, "server": True, "mcp": True},
            "cli_help_exit_code": cli_proc.returncode,
        }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("package_dir", type=Path, help="Path to apps/software-factory")
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=None,
        help="Optional directory to copy the verified tarball into.",
    )
    args = parser.parse_args()
    pkg_dir = args.package_dir.resolve()
    if not (pkg_dir / "package.json").is_file():
        print(json.dumps({"status": "fail", "stage": "args", "error": "package.json not found"}))
        return 2
    result = verify_package(pkg_dir, keep_tarball_dir=args.output_dir.resolve() if args.output_dir else None)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result.get("status") == "pass" else 1


if __name__ == "__main__":
    raise SystemExit(main())
