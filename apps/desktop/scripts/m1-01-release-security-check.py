"""Verify the default M1-01 release binary excludes the tray smoke surface.

This check is intentionally standard-library-only and read-only with respect
to tracked files. It validates:

1. PE x86-64 GUI subsystem and expected DllCharacteristics;
2. absence of the smoke environment-variable name, driver identifiers,
   report-only strings, and the smoke plugin name from the binary;
3. behavior: launching the default binary with the smoke environment variable
   set neither creates a report/ready marker nor exits via the smoke driver.
"""

from __future__ import annotations

import json
import os
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path

SMOKE_ENV = "PERSONAL_HQ_M1_01_TRAY_SMOKE_REPORT"
FORBIDDEN_MARKERS = [
    SMOKE_ENV.encode("ascii"),
    "m1-tray-smoke".encode("ascii"),
    "ready-for-tray-click".encode("ascii"),
    "tray-smoke".encode("ascii"),
    "restored_by_tray_click".encode("ascii"),
    "close_requested_observed".encode("ascii"),
    "run_tray_smoke".encode("ascii"),
    "TRAY_SMOKE_ENV".encode("ascii"),
]
EXPECTED_MACHINE = 0x8664
EXPECTED_MAGIC = 0x20B
EXPECTED_SUBSYSTEM = 2
EXPECTED_DLL_CHARACTERISTICS = 0x8160


def parse_pe_header(executable: Path) -> dict[str, int]:
    raw = executable.read_bytes()
    if raw[:2] != b"MZ":
        raise ValueError("missing MZ header")
    pe_offset = struct.unpack_from("<I", raw, 0x3C)[0]
    if raw[pe_offset : pe_offset + 4] != b"PE\0\0":
        raise ValueError("missing PE signature")
    coff = pe_offset + 4
    machine = struct.unpack_from("<H", raw, coff)[0]
    optional_header_size = struct.unpack_from("<H", raw, coff + 16)[0]
    optional = coff + 20
    magic = struct.unpack_from("<H", raw, optional)[0]
    if optional_header_size < 70:
        raise ValueError("optional header is too short")
    subsystem = struct.unpack_from("<H", raw, optional + 68)[0]
    dll_characteristics = struct.unpack_from("<H", raw, optional + 70)[0]
    return {
        "size": len(raw),
        "machine": machine,
        "magic": magic,
        "subsystem": subsystem,
        "dllCharacteristics": dll_characteristics,
    }


def main() -> int:
    desktop_root = Path(__file__).resolve().parents[1]
    executable = (
        desktop_root
        / "src-tauri"
        / "target"
        / "release"
        / "personal-hq-desktop.exe"
    )
    if not executable.is_file():
        print(
            json.dumps(
                {
                    "ok": False,
                    "stage": "artifact",
                    "error": f"missing default release executable: {executable}",
                },
                ensure_ascii=False,
                sort_keys=True,
            )
        )
        return 2

    try:
        header = parse_pe_header(executable)
        raw = executable.read_bytes()
    except (OSError, ValueError, struct.error) as exc:
        print(
            json.dumps(
                {
                    "ok": False,
                    "stage": "pe",
                    "error": str(exc),
                },
                ensure_ascii=False,
                sort_keys=True,
            )
        )
        return 2

    found_markers = [
        marker.decode("ascii", errors="replace")
        for marker in FORBIDDEN_MARKERS
        if marker in raw
    ]
    smoke_binary = (
        desktop_root
        / "target-tray-smoke"
        / "release"
        / "personal-hq-desktop.exe"
    )
    smoke_binary_has_feature = None
    if smoke_binary.is_file():
        smoke_raw = smoke_binary.read_bytes()
        smoke_binary_has_feature = (
            SMOKE_ENV.encode("ascii") in smoke_raw
            and "m1-tray-smoke".encode("ascii") in smoke_raw
        )

    behavior_ok = False
    behavior_error = None
    report_created = False
    ready_created = False
    process_alive_after_probe = False
    process_return_code = None
    probe_pid = None

    with tempfile.TemporaryDirectory(prefix="personal-hq-m1-01-release-") as temp_dir:
        report_path = Path(temp_dir) / "report.json"
        ready_path = Path(temp_dir) / "report.json.ready"
        env = os.environ.copy()
        env[SMOKE_ENV] = str(report_path)
        proc = subprocess.Popen(
            [str(executable)],
            cwd=str(desktop_root),
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        probe_pid = proc.pid
        try:
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline:
                if proc.poll() is not None:
                    break
                if report_path.exists() or ready_path.exists():
                    break
                time.sleep(0.05)
            report_created = report_path.exists()
            ready_created = ready_path.exists()
            process_return_code = proc.poll()
            process_alive_after_probe = process_return_code is None
            behavior_ok = (
                process_alive_after_probe and not report_created and not ready_created
            )
            if not behavior_ok:
                behavior_error = (
                    f"default release reacted to smoke env: alive="
                    f"{process_alive_after_probe}, report={report_created}, "
                    f"ready={ready_created}, exit={process_return_code}"
                )
        except Exception as exc:  # noqa: BLE001 - report exact probe failure
            behavior_error = str(exc)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)

    pe_ok = (
        header["machine"] == EXPECTED_MACHINE
        and header["magic"] == EXPECTED_MAGIC
        and header["subsystem"] == EXPECTED_SUBSYSTEM
        and header["dllCharacteristics"] == EXPECTED_DLL_CHARACTERISTICS
    )
    markers_ok = not found_markers
    ok = pe_ok and markers_ok and behavior_ok
    summary = {
        "ok": ok,
        "executable": str(executable),
        "pe": header,
        "peOk": pe_ok,
        "forbiddenMarkers": [marker.decode("ascii") for marker in FORBIDDEN_MARKERS],
        "foundForbiddenMarkers": found_markers,
        "markersAbsent": markers_ok,
        "smokeBinary": str(smoke_binary),
        "smokeBinaryHasExplicitFeature": smoke_binary_has_feature,
        "smokeEnv": SMOKE_ENV,
        "behavior": {
            "ok": behavior_ok,
            "pid": probe_pid,
            "aliveAfter3s": process_alive_after_probe,
            "reportCreated": report_created,
            "readyMarkerCreated": ready_created,
            "returnCodeWhileRunning": process_return_code,
            "error": behavior_error,
        },
    }
    print(json.dumps(summary, ensure_ascii=False, sort_keys=True))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
