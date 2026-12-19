"""Finite, current-user Task Scheduler host for one private PA configuration."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from xml.etree import ElementTree as ET

SCRIPT = Path(__file__).resolve()
WATCH = SCRIPT.parents[1] / "src" / "watch.ts"
PYTHON = Path(sys.executable).with_name("pythonw.exe")
SYSTEM = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32"


LEASE = ("PA_LEASE_TASK", "PA_LEASE_EPOCH", "PA_LEASE_TOKEN")
SF = ("SF_PA_TOKEN", "SF_PA_URL", "SF_PA_CALLER", "SF_PA_FACTORY", "SF_PA_PROJECT")


TASK_ID = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}")


def credentials(values, cfg):
    task_id = cfg.get("id")
    if (not isinstance(values, dict) or not isinstance(task_id, str) or not TASK_ID.fullmatch(task_id)
            or any(not isinstance(v, str) or not re.fullmatch(r"[!-~]+", v) for v in values.values())):
        raise ValueError("scope")
    chain = cfg.get("continuation")
    steps = chain.get("steps") if isinstance(chain, dict) else None
    if isinstance(steps, list) and steps and isinstance(steps[0], dict) and steps[0].get("system") == "sf":
        if (set(values) != set(SF) or not 32 <= len(values["SF_PA_TOKEN"]) <= 8192
                or not 3 <= len(steps) <= 8 or steps[0].get("id") != task_id):
            raise ValueError("scope")
        for step, system in zip(steps, ["sf", "acp"] + ["aap"]*(len(steps)-2)):
            if (not isinstance(step, dict) or set(step) != {"id", "system", "planDigest"}
                    or step["system"] != system or not isinstance(step["id"], str)
                    or not TASK_ID.fullmatch(step["id"]) or not isinstance(step["planDigest"], str)
                    or not re.fullmatch(r"[a-f0-9]{64}", step["planDigest"])):
                raise ValueError("scope")
    elif (set(values) not in (set(LEASE), set(LEASE+SF))
            or values["PA_LEASE_TASK"] != task_id
            or not re.fullmatch(r"[1-9][0-9]{0,15}", values["PA_LEASE_EPOCH"])
            or int(values["PA_LEASE_EPOCH"]) > 2**53-1
            or not 32 <= len(values["PA_LEASE_TOKEN"]) <= 8192):
        raise ValueError("scope")
    if "SF_PA_URL" in values:
        match = re.fullmatch(r"https?://(?:localhost|127\.0\.0\.1|\[::1\])(?::([0-9]{1,5}))?/?",
                             values["SF_PA_URL"], re.I)
        if not match or (match[1] and not 1 <= int(match[1]) <= 65535):
            raise ValueError("endpoint")
    return values


def dpapi(data, entropy, protect):
    import ctypes as c

    class Blob(c.Structure):
        _fields_ = [("size", c.c_uint32), ("data", c.c_void_p)]

    crypt = c.WinDLL("crypt32", use_last_error=True)
    operation = crypt.CryptProtectData if protect else crypt.CryptUnprotectData
    source = c.create_string_buffer(data)
    salt = c.create_string_buffer(entropy)
    incoming = Blob(len(data), c.addressof(source))
    extra = Blob(len(entropy), c.addressof(salt))
    output = Blob()
    # CRYPTPROTECT_UI_FORBIDDEN only. Never enable LOCAL_MACHINE.
    if not operation(c.byref(incoming), None, c.byref(extra), None, None, 1, c.byref(output)):
        raise c.WinError(c.get_last_error())
    try:
        return c.string_at(output.data, output.size)
    finally:
        c.memset(output.data, 0, output.size)
        c.windll.kernel32.LocalFree(c.c_void_p(output.data))


def binding(op, path, raw, cfg):
    side = Path(str(path)+".dpapi")
    entropy = hashlib.sha256(b"PA-Watch-v1\0" + os.path.normcase(str(path)).encode()
                             + b"\0" + raw).digest()
    if op == "bind":
        values = credentials({k: os.environ[k] for k in LEASE+SF if k in os.environ}, cfg)
        encrypted = dpapi(json.dumps(values).encode(), entropy, True)
        with tempfile.TemporaryDirectory(dir=path.parent) as folder:
            temporary = Path(folder) / "sealed"
            temporary.write_bytes(encrypted)
            # Windows rename is atomic and refuses an existing destination.
            temporary.rename(side)
        return None
    try:
        side.lstat()
    except FileNotFoundError:
        if op == "tick":
            # Legacy unbound ticks retain the invoking host environment.
            return {k: os.environ[k] for k in LEASE+SF if k in os.environ}
        raise
    if side.is_symlink() or not side.is_file():
        raise ValueError("sidecar")
    values = credentials(json.loads(dpapi(side.read_bytes(), entropy, False)), cfg)
    if op == "unbind":
        side.unlink()
    return values


def run(args, cwd, timeout=15, scope=None):
    env = os.environ.copy()
    for name in LEASE+SF:
        env.pop(name, None)
    if scope is not None:
        env.update(scope)
    env.update(ComSpec=str(SYSTEM / "cmd.exe"), PATHEXT=".COM;.EXE;.BAT;.CMD",
               PATH=str(SYSTEM) + ";" + env.get("PATH", ""))
    return subprocess.run(args, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                          capture_output=True, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000), timeout=timeout)


def arguments(path):
    return subprocess.list2cmdline(["-I", "-B", str(SCRIPT), "tick", str(path)])


def definition(path, task, interval, until):
    user = run([str(SYSTEM / "whoami.exe"), "/user", "/fo", "csv", "/nh"], SYSTEM)
    user.check_returncode()
    sid = re.search(rb"S-1-(?:\d+-)+\d+", user.stdout)
    if not sid:
        raise ValueError("identity")
    root = ET.Element("Task", version="1.3",
                      xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task")
    add = ET.SubElement
    add(add(root, "RegistrationInfo"), "Description").text = task
    trigger = add(add(root, "Triggers"), "TimeTrigger")
    add(add(trigger, "Repetition"), "Interval").text = f"PT{interval}M"
    for key, stamp in [("StartBoundary", time.time()+2), ("EndBoundary", until/1000)]:
        add(trigger, key).text = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(stamp))
    principal = add(add(root, "Principals"), "Principal", id="Owner")
    add(principal, "UserId").text = sid[0].decode("ascii")
    add(principal, "LogonType").text = "InteractiveToken"
    add(principal, "RunLevel").text = "LeastPrivilege"
    settings = add(root, "Settings")
    for key, value in dict(MultipleInstancesPolicy="IgnoreNew", DisallowStartIfOnBatteries="false",
                           StopIfGoingOnBatteries="false", StartWhenAvailable="true",
                           ExecutionTimeLimit="PT3M", DeleteExpiredTaskAfter="PT1H").items():
        add(settings, key).text = value
    action = add(add(root, "Actions", Context="Owner"), "Exec")
    add(action, "Command").text = str(PYTHON)
    add(action, "Arguments").text = arguments(path)
    add(action, "WorkingDirectory").text = str(path.parent)
    return ET.tostring(root, encoding="utf-16", xml_declaration=True)


def registered(path, task):
    result = run([str(SYSTEM / "schtasks.exe"), "/Query", "/TN", task, "/XML"], SYSTEM)
    if result.returncode:
        # Only treat a failed lookup as absent after a successful inventory.
        listing = run([str(SYSTEM / "schtasks.exe"), "/Query", "/FO", "CSV", "/NH"], SYSTEM)
        listing.check_returncode()
        if task.lower().encode() in listing.stdout.replace(b"\0", b"").lower():
            raise ValueError("query")
        return False
    data = result.stdout
    root = ET.fromstring(data.decode("utf-16" if b"\0" in data else "mbcs").strip())
    actions = root.find("{*}Actions")
    if (root.findtext("{*}RegistrationInfo/{*}Description") != task or
            actions is None or len(actions) != 1 or actions.find("{*}Exec") is None or
            actions[0].findtext("{*}Command") != str(PYTHON) or
            actions[0].findtext("{*}Arguments") != arguments(path) or
            actions[0].findtext("{*}WorkingDirectory") != str(path.parent)):
        raise ValueError("foreign")
    return True


def tick(path, node, raw, cfg, event=False):
    record = dict(startedAt=int(time.time()*1000), exit=None, timeout=False)
    try:
        scope = binding("tick", path, raw, cfg)
        scope["PA_WATCH_CONFIG_SHA256"] = hashlib.sha256(raw).hexdigest()
        args = [str(node), str(WATCH), str(path)]
        if event:
            args.extend(["--event", cfg.get("id")])
        result = run(args, path.parent, 150, scope)
        record["exit"] = result.returncode
        result.check_returncode()
    except subprocess.TimeoutExpired:
        record["timeout"] = True
        raise
    finally:
        with Path(str(path)+".runs.jsonl").open("a", encoding="utf8") as stream:
            stream.write(json.dumps(record)+"\n")


def execute(op, path):
    if not path.is_absolute() or op not in ("install", "remove", "status", "tick", "event", "bind", "unbind"):
        raise ValueError("arguments")
    path = path.resolve()
    task = "PA-Watch-" + hashlib.sha256(os.path.normcase(str(path)).encode()).hexdigest()[:24]
    command = str(SYSTEM / "schtasks.exe")
    if op in ("install", "tick", "event", "bind", "unbind"):
        raw = path.read_bytes()
        cfg = json.loads(raw.decode("utf-8-sig"))
        if op == "unbind":
            binding(op, path, raw, cfg)
            return dict(task=task, status="unbound")
        until, interval = cfg["until"], cfg["intervalMinutes"]
        node = Path(cfg["node"])
        if (type(interval) is not int or not 1 <= interval <= 44640 or type(until) is not int
                or not node.is_absolute() or node.suffix.lower() != ".exe" or not node.is_file()):
            raise ValueError("config")
        if op in ("tick", "event"):
            if until <= time.time()*1000:
                return dict(task=task, status="expired")
            tick(path, node, raw, cfg, op == "event")
            return dict(task=task, status="ticked")
        if until <= time.time()*1000+3000:
            raise ValueError("expiry")
        if op == "bind":
            binding(op, path, raw, cfg)
            return dict(task=task, status="bound")
    exists = registered(path, task)
    if op == "install":
        if exists:
            raise ValueError("exists")
        xml = definition(path, task, interval, until)
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "task.xml"
            file.write_bytes(xml)
            run([command, "/Create", "/TN", task, "/XML", str(file)], SYSTEM).check_returncode()
        if not registered(path, task):
            raise ValueError("missing")
        exists = True
    if op == "remove" and exists:
        run([command, "/Delete", "/TN", task, "/F"], SYSTEM).check_returncode()
        if registered(path, task):
            raise ValueError("remaining")
        return dict(task=task, status="removed")
    return dict(task=task, status="installed" if exists else "absent")


def report(fd, result):
    # pythonw leaves sys.stdout and sys.stderr unset even with redirected pipes.
    try:
        os.write(fd, (json.dumps(result)+"\n").encode("ascii"))
    except OSError:
        pass


if __name__ == "__main__":
    try:
        operation, config = sys.argv[1:]
        response = execute(operation, Path(config))
    except Exception as error:
        report(2, dict(error=type(error).__name__))
        sys.exit(1)
    report(1, response)
