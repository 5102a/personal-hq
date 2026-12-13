"""Local preflight for a committed PR branch. No network or hosted checks."""
import ast
import os
import re
import subprocess
import sys
from pathlib import Path

BASE = "refs/remotes/origin/main"
TYPES = "feat|fix|docs|refactor|test|chore|ci|build|perf|style|revert"


class Rejected(ValueError):
    """Only put short, non-sensitive diagnostic codes here."""


def check_branch(name):
    match = re.fullmatch(rf"(?:{TYPES})/([a-z0-9]+(?:-[a-z0-9]+)*)", name)
    if not match or not re.search("[a-z]", match[1]):
        raise Rejected("branch")


def check_title(title):
    match = re.fullmatch(rf"(?:{TYPES})(?:\(([^()\s]+)\))?!?: (.*)", title)
    if not match or not match[2].strip():
        raise Rejected("title")


def command(root, argv, error, data=None):
    # Never let an inherited Git worktree or index redirect a fixture.
    env = {k: v for k, v in os.environ.items()
           if k not in {"GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR",
                        "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"}}
    result = subprocess.run(argv, cwd=root, input=data or b"", env=env, capture_output=True,
                            timeout=120, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if result.returncode:
        raise Rejected(error)
    return result.stdout


def git(root, *args):
    raw = command(root, ["git", "--no-replace-objects", *args], "git-" + args[0])
    return raw.decode("utf-8").removesuffix("\n")


def create_branch(root, name):
    check_branch(name)
    if git(root, "status", "--porcelain"):
        raise Rejected("dirty")
    git(root, "switch", "--no-track", "-c", name, BASE)


def check_python(source):
    try:
        compile(source, "<script>", "exec")
        tree = ast.parse(source)
    except SyntaxError:
        raise Rejected("python-syntax") from None
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if node.name in {"setUp", "tearDown", "setUpClass", "tearDownClass"}:
                continue
            name = node.name
        elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            name = node.id
            if name.isupper():
                continue
        elif isinstance(node, ast.arg):
            name = node.arg
        else:
            continue
        if not re.fullmatch(r"[a-z_][a-z0-9_]*", name):
            raise Rejected("python-name")


def check_powershell(root, source):
    # Parse source as data. Do not dot-source or invoke the script under review.
    parser = r"""
    $ErrorActionPreference = 'Stop'
    [Console]::InputEncoding = [Text.Encoding]::UTF8
    $text = [Console]::In.ReadToEnd()
    $errors = $null
    $tree = [System.Management.Automation.Language.Parser]::ParseInput(
        $text, [ref]$null, [ref]$errors)
    if ($errors) { exit 1 }
    $functions = $tree.FindAll({param($node)
        $node -is [System.Management.Automation.Language.FunctionDefinitionAst]
    }, $true)
    foreach ($fn in $functions) {
        if ($fn.Name -cnotmatch '^[A-Z][A-Za-z0-9]*-[A-Z][A-Za-z0-9]*$') { exit 1 }
    }
    """
    command(root, ["powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle",
                   "Hidden", "-Command", parser], "powershell", source)


def inspect_pr(root):
    ref = git(root, "symbolic-ref", "HEAD")
    check_branch(ref.removeprefix("refs/heads/"))
    if git(root, "rev-parse", "--is-shallow-repository") != "false":
        raise Rejected("shallow")
    base = git(root, "rev-parse", "--verify", BASE + "^{commit}")
    head = git(root, "rev-parse", "--verify", "HEAD^{commit}")
    start = git(root, "merge-base", base, head)
    commits = git(root, "rev-list", "--no-merges", base + ".." + head).splitlines()
    if start == head:
        raise Rejected("empty")
    for sha in commits:
        message = git(root, "show", "-s", "--no-show-signature", "--format=%B", sha)
        try:
            check_title(message.partition("\n")[0])
        except Rejected:
            raise Rejected("title-" + sha[:12]) from None
    git(root, "diff", "--check", start, head)
    paths = git(root, "diff", "--name-only", "-z", "--diff-filter=AM", "--no-renames",
                start, head, "--", "scripts", "tests")
    for path in paths.split("\0"):
        if path.lower().endswith((".py", ".ps1")):
            source = command(root, ["git", "--no-replace-objects", "show", head + ":" + path], "blob")
            if path.lower().endswith(".py"):
                check_python(source)
            else:
                check_powershell(root, source)
    return len(commits)


def main(args):
    root = Path(__file__).resolve().parents[1]
    if len(args) == 2 and args[0] == "--create":
        create_branch(root, args[1])
        print("branch-created")
        return
    if args:
        raise Rejected("usage")
    if git(root, "status", "--porcelain"):
        raise Rejected("dirty")
    head = git(root, "rev-parse", "HEAD")
    count = inspect_pr(root)
    if sys.platform != "win32":
        raise Rejected("windows-required")
    for suite in ("test_check_pr.py", "test_offline.py"):
        command(root, [sys.executable, "-I", "-B", "tests/" + suite], suite)
    if head != git(root, "rev-parse", "HEAD") or git(root, "status", "--porcelain"):
        raise Rejected("changed")
    print(f"passed head={head} commits={count} suites=2")


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Rejected as exc:
        print("rejected", exc)
        sys.exit(1)
    except (OSError, UnicodeError, subprocess.SubprocessError):
        print("rejected environment")
        sys.exit(2)
