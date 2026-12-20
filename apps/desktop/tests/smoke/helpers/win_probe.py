"""Read-only Windows probe for the built Personal HQ desktop executable.

This helper is standard-library-only and never captures the screen, injects
input, changes display modes, or touches other processes. It:

1. parses the PE header (read-only) to confirm a GUI-subsystem binary;
2. launches the executable with an isolated environment and measures the time
   from process creation until the main window is visible, its message loop
   answers `WM_NULL`, and the renderer has executed its first host IPC call
   (observed read-only as a `node.exe` descendant spawned by the host's
   read-only PA adapter);
3. enumerates the process tree and top-level windows owned by that tree to
   record console/popup windows and expected WebView2/PA children;
4. asks the application's own GUI thread to exit (`WM_QUIT`) and verifies the
   exit code and that no descendant processes remain.

Usage:
    python -I -B win_probe.py launch < config.json
    python -I -B win_probe.py pe --exe <path>
"""

from __future__ import annotations

import ctypes
import ctypes.wintypes as wintypes
import json
import os
import struct
import subprocess
import sys
import time
from pathlib import Path

if os.name != "nt":
    raise SystemExit("desktop probe is Windows-only")

CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
WM_NULL = 0x0000
WM_CLOSE = 0x0010
WM_QUIT = 0x0012
SMTO_ABORTIFHUNG = 0x0002
TH32CS_SNAPPROCESS = 0x00000002
CONSOLE_WINDOW_CLASSES = {
    "ConsoleWindowClass",
    "CASCADIA_HOSTING_WINDOW_CLASS",
    "PseudoConsoleWindow",
}
INTERNAL_WINDOW_CLASSES = {"Tao Thread Event Target"}
CONSOLE_PROCESS_NAMES = {
    "conhost.exe",
    "cmd.exe",
    "powershell.exe",
    "pwsh.exe",
    "windowsterminal.exe",
    "openconsole.exe",
}

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

EnumWindowsProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
EnumChildProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

user32.EnumWindows.argtypes = [EnumWindowsProc, wintypes.LPARAM]
user32.EnumWindows.restype = wintypes.BOOL
user32.EnumChildWindows.argtypes = [wintypes.HWND, EnumChildProc, wintypes.LPARAM]
user32.EnumChildWindows.restype = wintypes.BOOL
user32.GetWindowThreadProcessId.argtypes = [
    wintypes.HWND,
    ctypes.POINTER(wintypes.DWORD),
]
user32.GetWindowThreadProcessId.restype = wintypes.DWORD
user32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.GetClassNameW.restype = ctypes.c_int
user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.GetWindowTextW.restype = ctypes.c_int
user32.IsWindowVisible.argtypes = [wintypes.HWND]
user32.IsWindowVisible.restype = wintypes.BOOL
user32.SendMessageTimeoutW.argtypes = [
    wintypes.HWND,
    wintypes.UINT,
    wintypes.WPARAM,
    wintypes.LPARAM,
    wintypes.UINT,
    wintypes.UINT,
    ctypes.POINTER(ctypes.c_size_t),
]
user32.SendMessageTimeoutW.restype = ctypes.c_size_t
user32.PostMessageW.argtypes = [
    wintypes.HWND,
    wintypes.UINT,
    wintypes.WPARAM,
    wintypes.LPARAM,
]
user32.PostMessageW.restype = wintypes.BOOL
user32.PostThreadMessageW.argtypes = [
    wintypes.DWORD,
    wintypes.UINT,
    wintypes.WPARAM,
    wintypes.LPARAM,
]
user32.PostThreadMessageW.restype = wintypes.BOOL


class PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", wintypes.DWORD),
        ("cntUsage", wintypes.DWORD),
        ("th32ProcessID", wintypes.DWORD),
        ("th32DefaultHeapID", ctypes.c_size_t),
        ("th32ModuleID", wintypes.DWORD),
        ("cntThreads", wintypes.DWORD),
        ("th32ParentProcessID", wintypes.DWORD),
        ("pcPriClassBase", wintypes.LONG),
        ("dwFlags", wintypes.DWORD),
        ("szExeFile", wintypes.WCHAR * 260),
    ]


kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
kernel32.Process32FirstW.argtypes = [
    wintypes.HANDLE,
    ctypes.POINTER(PROCESSENTRY32W),
]
kernel32.Process32FirstW.restype = wintypes.BOOL
kernel32.Process32NextW.argtypes = [
    wintypes.HANDLE,
    ctypes.POINTER(PROCESSENTRY32W),
]
kernel32.Process32NextW.restype = wintypes.BOOL
kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
kernel32.CloseHandle.restype = wintypes.BOOL


def parse_pe_header(executable: Path) -> dict[str, int]:
    """Read only the PE/COFF/optional header fields needed for verification."""
    with executable.open("rb") as handle:
        dos = handle.read(0x40)
        if dos[:2] != b"MZ":
            raise ValueError("missing MZ header")
        pe_offset = struct.unpack_from("<I", dos, 0x3C)[0]
        handle.seek(pe_offset)
        coff = handle.read(24)
        if coff[:4] != b"PE\0\0":
            raise ValueError("missing PE signature")
        machine = struct.unpack_from("<H", coff, 4)[0]
        optional_size = struct.unpack_from("<H", coff, 20)[0]
        if optional_size < 70:
            raise ValueError("optional header is too short")
        optional = handle.read(optional_size)
    magic = struct.unpack_from("<H", optional, 0)[0]
    subsystem = struct.unpack_from("<H", optional, 68)[0]
    dll_characteristics = struct.unpack_from("<H", optional, 70)[0]
    return {
        "size": executable.stat().st_size,
        "machine": machine,
        "magic": magic,
        "subsystem": subsystem,
        "dllCharacteristics": dll_characteristics,
    }


def list_processes() -> list[dict[str, object]]:
    """Snapshot all processes through Toolhelp32 (read-only)."""
    snapshot = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    invalid = ctypes.c_void_p(-1).value
    if snapshot is None or snapshot == invalid:
        raise OSError(f"CreateToolhelp32Snapshot failed: {ctypes.get_last_error()}")
    processes: list[dict[str, object]] = []
    try:
        entry = PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
        ok = kernel32.Process32FirstW(snapshot, ctypes.byref(entry))
        while ok:
            processes.append(
                {
                    "pid": int(entry.th32ProcessID),
                    "ppid": int(entry.th32ParentProcessID),
                    "name": str(entry.szExeFile),
                }
            )
            ok = kernel32.Process32NextW(snapshot, ctypes.byref(entry))
    finally:
        kernel32.CloseHandle(snapshot)
    return processes


def descendant_processes(
    root_pid: int, processes: list[dict[str, object]]
) -> list[dict[str, object]]:
    """Return every process whose parent chain reaches root_pid."""
    by_pid = {int(item["pid"]): item for item in processes}
    result: list[dict[str, object]] = []
    for item in processes:
        pid = int(item["pid"])
        if pid == root_pid:
            continue
        current = int(item["ppid"])
        seen: set[int] = set()
        while current and current not in seen:
            if current == root_pid:
                result.append(item)
                break
            seen.add(current)
            parent = by_pid.get(current)
            if parent is None:
                break
            current = int(parent["ppid"])
    return result


def window_info(hwnd: int) -> dict[str, object]:
    owner = wintypes.DWORD(0)
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(owner))
    class_name = ctypes.create_unicode_buffer(256)
    user32.GetClassNameW(hwnd, class_name, len(class_name))
    title = ctypes.create_unicode_buffer(512)
    user32.GetWindowTextW(hwnd, title, len(title))
    return {
        "hwnd": int(hwnd),
        "pid": int(owner.value),
        "className": class_name.value,
        "title": title.value,
        "visible": bool(user32.IsWindowVisible(hwnd)),
    }


def list_top_level_windows(pids: set[int]) -> list[dict[str, object]]:
    windows: list[dict[str, object]] = []

    @EnumWindowsProc
    def callback(hwnd: int, _lparam: int) -> bool:
        info = window_info(hwnd)
        if int(info["pid"]) in pids:
            windows.append(info)
        return True

    if not user32.EnumWindows(callback, 0):
        error = ctypes.get_last_error()
        raise OSError(f"EnumWindows failed with Win32 error {error}")
    return windows


def list_child_windows(hwnd: int) -> list[dict[str, object]]:
    children: list[dict[str, object]] = []

    @EnumChildProc
    def callback(child: int, _lparam: int) -> bool:
        children.append(window_info(child))
        return True

    user32.EnumChildWindows(hwnd, callback, 0)
    return children


def is_responsive(hwnd: int, timeout_ms: int = 250) -> bool:
    """Read-only `WM_NULL` ping: succeeds when the window's loop is pumping."""
    result = ctypes.c_size_t(0)
    ok = user32.SendMessageTimeoutW(
        hwnd, WM_NULL, 0, 0, SMTO_ABORTIFHUNG, timeout_ms, ctypes.byref(result)
    )
    return bool(ok)


def post_thread_message(thread_id: int, message: int) -> bool:
    return bool(user32.PostThreadMessageW(thread_id, message, 0, 0))


def post_message(hwnd: int, message: int) -> bool:
    return bool(user32.PostMessageW(hwnd, message, 0, 0))


def wait_for_process_exit(proc: subprocess.Popen[bytes], timeout_s: float) -> bool:
    try:
        proc.wait(timeout=timeout_s)
        return True
    except subprocess.TimeoutExpired:
        return False


def elapsed_ms(start_ns: int) -> float:
    return round((time.perf_counter_ns() - start_ns) / 1_000_000.0, 3)


def launch(config: dict[str, object]) -> dict[str, object]:
    exe = Path(str(config["exe"]))
    if not exe.is_file():
        return {"ok": False, "error": "missing executable"}
    cwd = Path(str(config.get("cwd", str(exe.parent))))
    expected_title = str(config.get("expectedTitle", "Personal HQ"))
    timeout_s = float(config.get("timeoutMs", 15000)) / 1000.0
    exit_timeout_s = float(config.get("exitTimeoutMs", 8000)) / 1000.0
    ipc_process = str(config.get("rendererIpcProcessName", "node.exe")).lower()
    require_ipc = bool(config.get("requireRendererIpc", True))
    overrides = config.get("env", {})
    if not isinstance(overrides, dict):
        return {"ok": False, "error": "env must be an object"}
    env = os.environ.copy()
    for key, value in overrides.items():
        env[str(key)] = str(value)

    start_ns = time.perf_counter_ns()
    try:
        proc = subprocess.Popen(
            [str(exe)],
            cwd=str(cwd),
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=CREATE_NO_WINDOW,
        )
    except OSError as exc:
        return {"ok": False, "error": f"spawn failed: {exc}"}

    pid = int(proc.pid)
    result: dict[str, object] = {
        "ok": False,
        "pid": pid,
        "exeName": exe.name,
    }
    main_window: dict[str, object] | None = None
    main_hwnd = 0
    window_ready_ns: int | None = None
    ipc_ready_ns: int | None = None
    ipc_seen: list[dict[str, object]] = []
    try:
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                result["error"] = (
                    f"process exited before ready with code {proc.returncode}"
                )
                result["exitCodeBeforeReady"] = proc.returncode
                return result
            if main_window is None:
                for window in list_top_level_windows({pid}):
                    if not window["visible"] or window["title"] != expected_title:
                        continue
                    hwnd = int(window["hwnd"])
                    if is_responsive(hwnd):
                        window_ready_ns = time.perf_counter_ns()
                        main_window = window
                        main_hwnd = hwnd
                        break
            elif require_ipc and ipc_ready_ns is None:
                descendants = descendant_processes(pid, list_processes())
                matched = [
                    item
                    for item in descendants
                    if str(item["name"]).lower() == ipc_process
                ]
                if matched:
                    ipc_ready_ns = time.perf_counter_ns()
                    ipc_seen = matched
            if main_window is not None and (
                not require_ipc or ipc_ready_ns is not None
            ):
                break
            time.sleep(0.003)
        if main_window is None:
            result["error"] = "timeout waiting for visible responsive main window"
            return result
        if require_ipc and ipc_ready_ns is None:
            result["error"] = (
                f"timeout waiting for renderer host IPC ({ipc_process} descendant)"
            )
            result["window"] = main_window
            result["windowReadyMs"] = round(
                (int(window_ready_ns) - start_ns) / 1_000_000.0, 3
            )
            return result

        ready_ns = ipc_ready_ns if require_ipc and ipc_ready_ns else window_ready_ns
        result["startupMs"] = round(
            (int(ready_ns) - start_ns) / 1_000_000.0, 3
        )
        result["windowReadyMs"] = round(
            (int(window_ready_ns) - start_ns) / 1_000_000.0, 3
        )
        result["rendererIpcReadyMs"] = (
            round((int(ipc_ready_ns) - start_ns) / 1_000_000.0, 3)
            if ipc_ready_ns is not None
            else None
        )
        result["rendererIpcProcesses"] = ipc_seen
        result["window"] = main_window
        result["childWindows"] = list_child_windows(main_hwnd)
        result["processAliveAtReady"] = proc.poll() is None

        snapshot = list_processes()
        descendants = descendant_processes(pid, snapshot)
        tree_pids = {pid} | {int(item["pid"]) for item in descendants}
        windows = list_top_level_windows(tree_pids)
        console_windows = [
            window
            for window in windows
            if window["className"] in CONSOLE_WINDOW_CLASSES
        ]
        unexpected_visible = [
            window
            for window in windows
            if window["visible"]
            and int(window["hwnd"]) != main_hwnd
            and window["className"] not in INTERNAL_WINDOW_CLASSES
        ]
        console_children = [
            item
            for item in descendants
            if str(item["name"]).lower() in CONSOLE_PROCESS_NAMES
        ]
        result["windows"] = windows
        result["visibleTopLevelWindows"] = [
            window for window in windows if window["visible"]
        ]
        result["unexpectedVisibleWindows"] = unexpected_visible
        result["consoleWindows"] = console_windows
        result["processTree"] = {
            "root": {"pid": pid, "name": exe.name},
            "descendants": descendants,
            "descendantNames": sorted({str(item["name"]) for item in descendants}),
            "consoleChildProcesses": console_children,
        }

        thread_id = user32.GetWindowThreadProcessId(main_hwnd, None)
        shutdown_start_ns = time.perf_counter_ns()
        method = "wm_quit"
        if not post_thread_message(thread_id, WM_QUIT):
            method = "wm_close_then_wm_quit"
            post_message(main_hwnd, WM_CLOSE)
            post_thread_message(thread_id, WM_QUIT)
        exited = wait_for_process_exit(proc, exit_timeout_s)
        if not exited:
            method = "wm_close_then_wm_quit_retry"
            post_message(main_hwnd, WM_CLOSE)
            post_thread_message(thread_id, WM_QUIT)
            exited = wait_for_process_exit(proc, 2.0)
        if not exited:
            method = "terminate"
            proc.kill()
            proc.wait(timeout=5.0)
        exit_code = proc.returncode
        clean_exit = bool(exited and method != "terminate" and exit_code == 0)
        result["shutdown"] = {
            "cleanExit": clean_exit,
            "exitCode": exit_code,
            "method": method,
            "exitWaitMs": elapsed_ms(shutdown_start_ns),
        }

        # Wait for descendants (WebView2 helpers and PA CLI children) to exit.
        recorded = {int(item["pid"]): str(item["name"]) for item in descendants}
        leftover: list[dict[str, object]] = []
        cleanup_deadline = time.monotonic() + 5.0
        while True:
            current = list_processes()
            leftover = [
                item
                for item in current
                if int(item["pid"]) in recorded
                and str(item["name"]) == recorded[int(item["pid"])]
            ]
            if not leftover or time.monotonic() >= cleanup_deadline:
                break
            time.sleep(0.05)
        result["leftoverDescendants"] = leftover
        ok = (
            bool(main_window["visible"])
            and bool(result["processAliveAtReady"])
            and clean_exit
            and not console_windows
            and not console_children
            and not unexpected_visible
            and not leftover
        )
        result["ok"] = ok
        if not ok:
            result["error"] = "probe assertions failed"
        return result
    except Exception as exc:  # noqa: BLE001 - always report exact probe failure
        result["error"] = f"probe error: {exc}"
        return result
    finally:
        if proc.poll() is None:
            try:
                proc.kill()
                proc.wait(timeout=5.0)
            except OSError:
                pass


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print(json.dumps({"ok": False, "error": "missing mode"}))
        return 2
    mode = argv[1]
    if mode == "pe":
        if len(argv) != 4 or argv[2] != "--exe":
            print(json.dumps({"ok": False, "error": "usage: pe --exe <path>"}))
            return 2
        try:
            header = parse_pe_header(Path(argv[3]))
        except (OSError, ValueError, struct.error) as exc:
            print(json.dumps({"ok": False, "error": str(exc)}))
            return 1
        print(json.dumps({"ok": True, "pe": header}, sort_keys=True))
        return 0
    if mode == "launch":
        raw = sys.stdin.read()
        try:
            config = json.loads(raw) if raw.strip() else {}
        except json.JSONDecodeError as exc:
            print(json.dumps({"ok": False, "error": f"invalid config JSON: {exc}"}))
            return 2
        if not isinstance(config, dict):
            print(json.dumps({"ok": False, "error": "config must be an object"}))
            return 2
        result = launch(config)
        print(json.dumps(result, ensure_ascii=False, sort_keys=True))
        return 0 if result.get("ok") else 1
    print(json.dumps({"ok": False, "error": f"unknown mode: {mode}"}))
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
