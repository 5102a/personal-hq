"""Zero-popup Windows subprocess runner invoked via pythonw.exe.

Reads a JSON job file (argv[1]), executes the command with CREATE_NO_WINDOW
and sanitized Windows environment variables, captures stdout/stderr, and writes
a JSON result file (argv[2]). Ensures zero visible console window flash even
for .cmd / .bat / Node / Git / PowerShell chains.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path


def build_env(extra_env: dict[str, str] | None) -> dict[str, str]:
    env = os.environ.copy()
    if extra_env:
        for k, v in extra_env.items():
            if v is None:
                env.pop(k, None)
            else:
                env[k] = str(v)

    if os.name == "nt":
        system_root = env.get("SystemRoot") or r"C:\Windows"
        system32 = os.path.join(system_root, "System32")
        path_val = env.get("PATH") or env.get("Path") or ""
        if system32.lower() not in path_val.lower():
            path_val = f"{path_val};{system32}" if path_val else system32
            env["PATH"] = path_val
        if not env.get("ComSpec"):
            env["ComSpec"] = os.path.join(system32, "cmd.exe")
        pathext = env.get("PATHEXT") or ""
        required_exts = [".COM", ".EXE", ".BAT", ".CMD"]
        for ext in required_exts:
            if ext not in pathext.upper():
                pathext = f"{pathext};{ext}" if pathext else ext
        env["PATHEXT"] = pathext

    return env


def kill_process_tree(pid: int) -> None:
    if os.name == "nt":
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        try:
            subprocess.run(
                ["taskkill", "/PID", str(pid), "/T", "/F"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=creationflags,
                timeout=10,
                check=False,
            )
        except Exception:
            pass
    else:
        try:
            os.kill(pid, 9)
        except Exception:
            pass


def main() -> int:
    if len(sys.argv) < 3:
        return 2

    job_path = Path(sys.argv[1])
    out_path = Path(sys.argv[2])
    job = json.loads(job_path.read_text(encoding="utf-8"))

    cmd = job["command"]
    args = job.get("args") or []
    shell = bool(job.get("shell", False))
    cwd = job.get("cwd") or None
    timeout_sec = float(job.get("timeoutSec", 300))
    stdin_text = job.get("stdin")
    env = build_env(job.get("env"))

    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
    startupinfo = None
    if os.name == "nt":
        startupinfo = subprocess.STARTUPINFO()
        startupinfo.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        startupinfo.wShowWindow = 0

    resolved_cmd = cmd
    if not shell and os.name == "nt":
        found = shutil.which(cmd, path=env.get("PATH") or env.get("Path"))
        if found:
            resolved_cmd = found

    full_cmd = cmd if shell else [resolved_cmd, *args]
    started = time.monotonic()
    timed_out = False
    stdout_str = ""
    stderr_str = ""
    exit_code = -1
    spawn_error = None
    proc = None
    spawn_failed = False

    try:
        proc = subprocess.Popen(
            full_cmd,
            cwd=cwd,
            env=env,
            shell=shell,
            stdin=subprocess.PIPE if stdin_text is not None else subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=creationflags,
            startupinfo=startupinfo,
        )
        try:
            stdout_str, stderr_str = proc.communicate(input=stdin_text, timeout=timeout_sec)
            exit_code = proc.returncode if proc.returncode is not None else -1
        except subprocess.TimeoutExpired:
            timed_out = True
            kill_process_tree(proc.pid)
            try:
                stdout_str, stderr_str = proc.communicate(timeout=5)
            except Exception:
                pass
            exit_code = 124
    except Exception as exc:
        # Only a missing executable before process creation proves non-dispatch.
        # An exit code of 127 or a communication error does not permit replay.
        spawn_failed = proc is None and isinstance(exc, FileNotFoundError) and not shell
        spawn_error = str(exc)
        exit_code = 127

    duration_ms = int((time.monotonic() - started) * 1000)
    result = {
        "exitCode": exit_code,
        "stdout": stdout_str,
        "stderr": stderr_str,
        "timedOut": timed_out,
        "durationMs": duration_ms,
        "error": spawn_error,
        "spawnFailed": spawn_failed,
    }
    out_path.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
