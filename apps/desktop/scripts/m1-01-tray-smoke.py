"""M1-01 Windows runtime smoke for the real Tauri tray and window lifecycle.

Builds the application into an isolated `tray-smoke` Cargo target directory
with the explicit `tray-smoke` feature, then starts that GUI-subsystem binary
with `CREATE_NO_WINDOW`.

The Rust smoke path hides the main window, waits for the same private
`Shell_NotifyIcon` message that a left-click on the tray icon generates, checks
that the real `CloseRequested` guard blocks exit, and finally dispatches Quit.

This runner intentionally uses only the Python standard library, never touches
the normal release target directory, and keeps all window interactions scoped
to the process it started.
"""

from __future__ import annotations

import ctypes
import ctypes.wintypes as wintypes
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

if os.name != "nt":
    raise SystemExit("M1-01 tray smoke is Windows-only")

WM_USER_TRAYICON = 6002
WM_LBUTTONUP = 0x0202
TRAY_WINDOW_CLASS = "tray_icon_app"
SMOKE_ENV = "PERSONAL_HQ_M1_01_TRAY_SMOKE_REPORT"
FEATURE = "tray-smoke"
TARGET_DIR_NAME = "target-tray-smoke"
TIMEOUT_SECONDS = 30.0
MARKER_TIMEOUT_SECONDS = 12.0
BUILD_TIMEOUT_SECONDS = 600.0

user32 = ctypes.WinDLL("user32", use_last_error=True)

EnumWindowsProc = ctypes.WINFUNCTYPE(
    wintypes.BOOL, wintypes.HWND, wintypes.LPARAM
)
user32.EnumWindows.argtypes = [EnumWindowsProc, wintypes.LPARAM]
user32.EnumWindows.restype = wintypes.BOOL
user32.GetWindowThreadProcessId.argtypes = [
    wintypes.HWND,
    ctypes.POINTER(wintypes.DWORD),
]
user32.GetWindowThreadProcessId.restype = wintypes.DWORD
user32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.GetClassNameW.restype = ctypes.c_int
user32.PostMessageW.argtypes = [
    wintypes.HWND,
    wintypes.UINT,
    wintypes.WPARAM,
    wintypes.LPARAM,
]
user32.PostMessageW.restype = wintypes.BOOL


def find_tool(name: str) -> str:
    """Locate an executable without relying on shell aliases or .cmd shims."""
    found = shutil.which(name)
    if not found:
        raise FileNotFoundError(f"required executable not found on PATH: {name}")
    return found


def hidden_subprocess_kwargs() -> dict[str, object]:
    return {
        "creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0),
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
    }


def run_checked(
    command: list[str],
    *,
    cwd: Path,
    timeout: float,
    label: str,
) -> tuple[int, str, str]:
    completed = subprocess.run(
        command,
        cwd=str(cwd),
        timeout=timeout,
        **hidden_subprocess_kwargs(),
    )
    if completed.returncode != 0:
        raise RuntimeError(
            f"{label} failed with exit {completed.returncode}: "
            f"{completed.stderr.strip() or completed.stdout.strip()}"
        )
    return completed.returncode, completed.stdout, completed.stderr


def build_smoke_binary(desktop_root: Path, target_dir: Path) -> Path:
    """Build the explicit-feature GUI binary without running the frontend."""
    node = find_tool("node")
    cargo = find_tool("cargo")
    vite_bin = desktop_root / "node_modules" / "vite" / "bin" / "vite.js"
    tauri_root = desktop_root / "src-tauri"
    if not vite_bin.is_file():
        raise FileNotFoundError(
            f"missing Vite entry point (run pnpm install first): {vite_bin}"
        )

    run_checked(
        [node, str(vite_bin), "build"],
        cwd=desktop_root,
        timeout=BUILD_TIMEOUT_SECONDS,
        label="Vite frontend build",
    )
    run_checked(
        [
            cargo,
            "build",
            "--locked",
            "--release",
            "--features",
            FEATURE,
            "--target-dir",
            str(target_dir),
        ],
        cwd=tauri_root,
        timeout=BUILD_TIMEOUT_SECONDS,
        label="feature-gated tray-smoke Cargo build",
    )
    executable = target_dir / "release" / "personal-hq-desktop.exe"
    if not executable.is_file():
        raise FileNotFoundError(f"missing smoke executable: {executable}")
    return executable


def find_tray_window(pid: int) -> int | None:
    """Find the tray-icon helper window owned by exactly this process ID."""
    matches: list[int] = []

    @EnumWindowsProc
    def callback(hwnd: int, _lparam: int) -> bool:
        owner = wintypes.DWORD(0)
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
        if owner.value != pid:
            return True
        class_name = ctypes.create_unicode_buffer(256)
        length = user32.GetClassNameW(hwnd, class_name, len(class_name))
        if length > 0 and class_name.value == TRAY_WINDOW_CLASS:
            matches.append(int(hwnd))
        return True

    if not user32.EnumWindows(callback, 0):
        error = ctypes.get_last_error()
        raise OSError(f"EnumWindows failed with Win32 error {error}")
    return matches[0] if matches else None


def post_tray_left_click(pid: int) -> int:
    """Post WM_USER_TRAYICON/WM_LBUTTONUP to this process's tray window."""
    deadline = time.monotonic() + MARKER_TIMEOUT_SECONDS
    while time.monotonic() < deadline:
        hwnd = find_tray_window(pid)
        if hwnd is not None:
            if not user32.PostMessageW(hwnd, WM_USER_TRAYICON, 0, WM_LBUTTONUP):
                error = ctypes.get_last_error()
                raise OSError(f"PostMessageW failed with Win32 error {error}")
            return hwnd
        time.sleep(0.05)
    raise TimeoutError("tray_icon_app window for the spawned PID was not found")


def main() -> int:
    desktop_root = Path(__file__).resolve().parents[1]
    target_dir = desktop_root / TARGET_DIR_NAME
    try:
        executable = build_smoke_binary(desktop_root, target_dir)
    except Exception as exc:  # noqa: BLE001 - report build failures as JSON
        print(
            json.dumps(
                {
                    "ok": False,
                    "stage": "build",
                    "feature": FEATURE,
                    "error": str(exc),
                },
                ensure_ascii=False,
                sort_keys=True,
            )
        )
        return 2

    with tempfile.TemporaryDirectory(prefix="personal-hq-m1-01-tray-") as temp_dir:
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

        try:
            deadline = time.monotonic() + MARKER_TIMEOUT_SECONDS
            while not ready_path.is_file() and proc.poll() is None:
                if time.monotonic() >= deadline:
                    raise TimeoutError("Rust smoke path did not write the ready marker")
                time.sleep(0.05)

            if proc.poll() is not None:
                raise RuntimeError(
                    f"desktop process exited before marker with code {proc.returncode}"
                )

            tray_hwnd = post_tray_left_click(proc.pid)
            try:
                return_code = proc.wait(timeout=TIMEOUT_SECONDS)
            except subprocess.TimeoutExpired as exc:
                raise TimeoutError(
                    "desktop process did not exit within the smoke timeout"
                ) from exc

            report: dict[str, object] = {}
            if report_path.is_file():
                report = json.loads(report_path.read_text(encoding="utf-8"))
            ok = (
                return_code == 0
                and isinstance(report, dict)
                and report.get("ok") is True
                and report.get("exitCode") == 0
            )
            summary = {
                "ok": ok,
                "feature": FEATURE,
                "binary": str(executable),
                "processReturnCode": return_code,
                "trayWindowFound": bool(tray_hwnd),
                "report": report,
            }
            print(json.dumps(summary, ensure_ascii=False, sort_keys=True))
            return 0 if ok else 1
        except Exception as exc:  # noqa: BLE001 - preserve exact failure in the report
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)
            report: dict[str, object] = {}
            if report_path.is_file():
                try:
                    report = json.loads(report_path.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError):
                    report = {}
            summary = {
                "ok": False,
                "feature": FEATURE,
                "processReturnCode": proc.returncode,
                "error": str(exc),
                "report": report,
            }
            print(json.dumps(summary, ensure_ascii=False, sort_keys=True))
            return 1
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)


if __name__ == "__main__":
    sys.exit(main())
