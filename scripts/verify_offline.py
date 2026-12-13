"""Validate the repository skill manifest or rehearse synthetic receipts."""
import json
import re
import stat
import sys
from pathlib import Path


SKILLS = {"session-coordinator", "engineering-controls-auditor",
          "quality-assurance-coordinator", "skill-evaluator"}
MANIFEST = ".harness/skills.json"


def unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("duplicate field")
    return fields


def local_file(root, relative):
    """Only called with fixed repository paths. Reject links before following them."""
    path = root
    for part in relative.split("/"):
        path = path / part
        info = path.lstat()
        if (stat.S_ISLNK(info.st_mode)
                or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
            raise ValueError("redirected path")
    if not stat.S_ISREG(info.st_mode) or not info.st_size:
        raise ValueError("invalid file")
    return path


def check_skills(root):
    """Check the repository contract, without resolving or loading installed skills."""
    data = json.loads(local_file(root, MANIFEST).read_text(encoding="utf-8"),
                      object_pairs_hook=unique_fields)
    if not isinstance(data, dict) or data.keys() != {"schema", "skills", "guide", "check"}:
        raise ValueError("invalid fields")
    if type(data["schema"]) is not int or data["schema"] != 1:
        raise ValueError("invalid schema")
    pins = data["skills"]
    if not isinstance(pins, dict) or pins.keys() != SKILLS:
        raise ValueError("invalid skills")
    if any(not isinstance(pin, str) or not re.fullmatch("[0-9a-f]{64}", pin)
           for pin in pins.values()):
        raise ValueError("invalid fingerprint")
    if data["guide"] != "AGENTS.md" or data["check"] != "scripts/verify_offline.py":
        raise ValueError("invalid reference")
    guide = local_file(root, "AGENTS.md").read_text(encoding="utf-8")
    local_file(root, "scripts/verify_offline.py")
    if not re.search(r"\[[^]\n]+\]\(\.harness/skills\.json\)", guide):
        raise ValueError("missing manifest link")


def decide(task, receipt, allowed):
    """Check a synthetic task and the last correlated archive result. No I/O."""
    if not isinstance(task, dict):
        return "invalid"
    for key in ("task_id", "status"):
        if not isinstance(task.get(key), str) or not task[key].strip():
            return "invalid"

    if receipt is not None:
        if not isinstance(receipt, dict):
            return "invalid"
        code = receipt.get("robocopy_exit_code")
        if (receipt.get("task_id") != task["task_id"]
                or receipt.get("kind") != "nas-archive"
                or receipt.get("mode") != "execute"
                or type(receipt.get("ok")) is not bool
                or type(code) is not int or code < 0
                or receipt.get("sqlite_backup") not in ("ok", "skipped", "failed")):
            return "invalid"
        if not receipt["ok"]:
            return "hold"
        if code >= 8 or receipt["sqlite_backup"] == "failed":
            return "invalid"
        return "duplicate"

    if task["status"] != "new":
        return "hold"
    return "simulate" if allowed is True else "denied"


def example(case):
    task = {"task_id": "T1", "status": "new"}
    receipt = None
    attempts = 0
    if case in ("timeout", "unknown"):
        task["status"] = case
    elif case == "missing":
        del task["task_id"]

    for _ in range(2 if case in ("retry", "corrupt") else 1):
        decision = decide(task, receipt, case != "denied")
        if decision == "simulate":
            attempts += 1
            # Model a completed operation whose acknowledgement may be lost.
            receipt = {
                "task_id": "T1", "kind": "nas-archive", "mode": "execute",
                "ok": True, "sqlite_backup": "ok", "robocopy_exit_code": 1,
            }
            task["status"] = "timeout"
            if case == "corrupt":
                receipt["robocopy_exit_code"] = 8
    return {"decision": decision, "simulations": attempts}


def main(args):
    if args == ["skills"]:
        try:
            check_skills(Path(__file__).resolve().parents[1])
        except (OSError, ValueError, RecursionError):
            print("invalid skill manifest or reference")
            return 2
        print("skill manifest ok")
        return 0
    cases = ("normal", "retry", "corrupt", "denied", "timeout", "unknown", "missing")
    if len(args) > 1 or (args and args[0] not in cases):
        print("usage: verify_offline.py [skills|" + "|".join(cases) + "]")
        return 2
    result = example(args[0] if args else "normal")
    print(json.dumps(result))
    return {"simulate": 0, "duplicate": 0, "invalid": 2, "hold": 3, "denied": 4}[result["decision"]]


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
