"""Single-use, windowless Claude transport. Never forward diagnostics."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import contextmanager

AUTH = ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN")
ROUTE = (*AUTH, "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL")


def route():
    # Select one source atomically so a URL override cannot redirect a stored key.
    source = os.environ
    if not any(source.get(k) for k in AUTH):
        settings = Path.home() / ".claude" / "settings.json"
        source = json.loads(settings.read_text(encoding="utf-8-sig")).get("env", {})
    values = {k: source[k] for k in ROUTE if isinstance(source.get(k), str) and source[k].strip()}
    if not any(k in values for k in AUTH):
        raise ValueError()
    return values


@contextmanager
def workspace():
    # Windows may briefly retain a killed process's working-directory handle.
    tmp = tempfile.TemporaryDirectory(prefix="pa-wake-")
    try:
        yield tmp.name
    finally:
        for delay in (0.02, 0.1, 0.3):
            try:
                tmp.cleanup()
                break
            except PermissionError:
                time.sleep(delay)
        else:
            tmp.cleanup()


def main():
    try:
        env = route()
    except Exception:
        return 2
    prompt = sys.stdin.buffer.read(2049)
    if not prompt or len(prompt) > 2048:
        return 1
    with workspace() as work:
        system = os.environ["SystemRoot"]
        bin_dir = os.path.join(system, "System32")
        env.update(SystemRoot=system, PATH=bin_dir, ComSpec=os.path.join(bin_dir, "cmd.exe"),
                   PATHEXT=".COM;.EXE;.BAT;.CMD", TEMP=work, TMP=work, USERPROFILE=work,
                   HOME=work, CLAUDE_CONFIG_DIR=work, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",
                   DISABLE_AUTOUPDATER="1", CLAUDE_CODE_MAX_RETRIES="0")
        args = [sys.argv[1], "--bare", "-p", "--output-format", "json", "--tools", "",
                "--strict-mcp-config", "--disable-slash-commands", "--setting-sources", "",
                "--no-session-persistence", "--max-turns", "1"]
        with subprocess.Popen(args, cwd=work, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW) as child:
            expired = threading.Event()

            def stop():
                expired.set()
                child.kill()

            timer = threading.Timer(70, stop)
            timer.start()
            try:
                child.stdin.write(prompt)
                child.stdin.close()
                data = child.stdout.read(65537)
                if len(data) > 65536:
                    child.kill()
                    return 4
                status = child.wait()
                if expired.is_set():
                    return 3
                if status:
                    return 1
                sys.stdout.buffer.write(data)
                return 0
            finally:
                timer.cancel()
                timer.join()
                if child.poll() is None:
                    child.kill()
                child.wait()


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        sys.exit(1)
