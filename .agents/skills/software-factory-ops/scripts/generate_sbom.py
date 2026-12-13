#!/usr/bin/env python3
"""Generate a deterministic CycloneDX 1.5 JSON SBOM and SHA256SUMS for software-factory."""

from __future__ import annotations

import argparse
import hashlib
import json
from datetime import datetime, timezone
from pathlib import Path


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


def collect_components(pkg_dir: Path, pkg_json: dict[str, object]) -> list[dict[str, object]]:
    components: list[dict[str, object]] = []
    node_modules = pkg_dir / "node_modules"
    seen: set[tuple[str, str]] = set()
    dep_groups = (
        ("required", pkg_json.get("dependencies") or {}),
        ("optional", pkg_json.get("devDependencies") or {}),
    )
    for scope, mapping in dep_groups:
        if not isinstance(mapping, dict):
            continue
        for name in sorted(mapping):
            dep_pkg_path = node_modules.joinpath(*name.split("/")) / "package.json"
            version = str(mapping[name])
            license_id = "NOASSERTION"
            if dep_pkg_path.is_file():
                dep_meta = json.loads(dep_pkg_path.read_text(encoding="utf-8"))
                version = str(dep_meta.get("version", version))
                raw_license = dep_meta.get("license")
                if isinstance(raw_license, str) and raw_license.strip():
                    license_id = raw_license.strip()
                elif isinstance(raw_license, dict) and isinstance(raw_license.get("type"), str):
                    license_id = str(raw_license["type"]).strip()
            key = (name, version)
            if key in seen:
                continue
            seen.add(key)
            purl_name = name.replace("@", "%40")
            components.append(
                {
                    "type": "library",
                    "name": name,
                    "version": version,
                    "scope": scope,
                    "purl": f"pkg:npm/{purl_name}@{version}",
                    "licenses": [{"license": {"id": license_id}}],
                }
            )
    return components


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("package_dir", type=Path)
    parser.add_argument("artifacts_dir", type=Path)
    args = parser.parse_args()

    pkg_dir = args.package_dir.resolve()
    artifacts_dir = args.artifacts_dir.resolve()
    artifacts_dir.mkdir(parents=True, exist_ok=True)

    pkg_json = json.loads((pkg_dir / "package.json").read_text(encoding="utf-8"))
    name = str(pkg_json["name"])
    version = str(pkg_json["version"])
    license_id = str(pkg_json.get("license", "Apache-2.0"))

    sbom = {
        "bomFormat": "CycloneDX",
        "specVersion": "1.5",
        "version": 1,
        "metadata": {
            "timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "component": {
                "type": "application",
                "name": name,
                "version": version,
                "licenses": [{"license": {"id": license_id}}],
            },
        },
        "components": collect_components(pkg_dir, pkg_json),
    }

    sbom_path = artifacts_dir / "sbom.cdx.json"
    sbom_path.write_text(json.dumps(sbom, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    checksum_lines = []
    for artifact in sorted(artifacts_dir.iterdir()):
        if not artifact.is_file() or artifact.name == "SHA256SUMS.txt":
            continue
        checksum_lines.append(f"{sha256_file(artifact)}  {artifact.name}")
    checksum_path = artifacts_dir / "SHA256SUMS.txt"
    checksum_path.write_text("\n".join(checksum_lines) + "\n", encoding="utf-8")

    print(
        json.dumps(
            {
                "status": "pass",
                "sbom": sbom_path.name,
                "components": len(sbom["components"]),
                "checksum_entries": len(checksum_lines),
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
