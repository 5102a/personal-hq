"""Read-only repository configuration drift self-check.

Default mode checks:
- apps/* directory coverage by .github/dependabot.yml and .github/CODEOWNERS
- Software Factory runtime.transportMode and single-track provider legality
- plaintext apiKey keys in YAML (use apiKeyEnv instead)

Comparison mode (--base <sha> --head <sha>):
- reads the fixed security/config/contract inventory from both commits via git
- reports affected files with before/after SHA-256 and a drift conclusion
- fails closed on invalid/unknown SHAs, missing inventory or unsupported blobs

Exit codes:
- 0: all checks passed (or comparison found no drift)
- 1: configuration drift detected
- 2: usage error or invalid/unreadable configuration

When PyYAML is unavailable (for example on CI runners without it), a
conservative fallback parser handles the repository's YAML subset. Flow-style
mappings/sequences are parsed when they stay within that strict subset; any
malformed or unsupported structure, including anchors, aliases, and tags,
raises `invalid-yaml` (exit 2) instead of being treated as a plain scalar, so
checks never silently pass drift.

This script never reads the network, user home directories, credential files,
or writes into the checked repository.
"""
import argparse
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
from pathlib import Path


ALLOWED_TRANSPORT_MODES = {"aether-hub", "local-only"}
LOCAL_TRACK_KINDS = {"local-cli", "cli-agent"}
HUB_TRACK_KINDS = {"aether-a2a"}
FORBIDDEN_YAML_EXTENSIONS = {".yaml", ".yml"}
FACTORY_CONFIG_NAMES = {"factory.yaml", "factory.yml", "agents.yaml", "agents.yml"}
# Generated lockfiles are never configuration: skip them instead of parsing large trees.
LOCK_FILE_NAMES = {"pnpm-lock.yaml", "pnpm-lock.yml", "npm-shrinkwrap.yaml"}
SKIP_DIRS = {".git", "node_modules", "dist", "build", ".next", ".venv", "venv"}
MAX_YAML_BYTES = 1 << 20
MAX_COMPARE_BYTES = 4 << 20
SHA_PATTERN = re.compile(r"[0-9a-fA-F]{7,40}")
# Fixed inventory for --base/--head comparison mode. Paths are repo-relative POSIX
# globs matched against the commit tree, never against the working tree.
COMPARE_INVENTORY = (
    (".github/workflows/*.yml", "ci-workflow"),
    (".github/workflows/*.yaml", "ci-workflow"),
    (".github/dependabot.yml", "governance-config"),
    (".github/CODEOWNERS", "governance-config"),
    (".harness/skills.json", "governance-config"),
    ("apps/*/factory.yaml", "factory-config"),
    ("apps/*/factory.yml", "factory-config"),
    ("apps/*/agents.yaml", "factory-config"),
    ("apps/*/agents.yml", "factory-config"),
    ("apps/software-factory/schemas/*.json", "contract-schema"),
    ("apps/software-factory/src/config/loader.ts", "config-contract"),
    ("apps/software-factory/src/optimization/router.ts", "gateway-routing"),
    ("apps/software-factory/src/pa/protocol.ts", "pa-contract"),
    ("apps/software-factory/package.json", "package-manifest"),
    ("apps/personal-agent/package.json", "package-manifest"),
)
GIT_ENV_BLOCKLIST = {
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
}
CODEOWNER_TOKEN = re.compile(r"(^|\s)@[A-Za-z0-9][A-Za-z0-9_-]*(/[A-Za-z0-9][A-Za-z0-9_-]*)?($|\s)")
_UNSAFE_KEY_CHARS = re.compile(r"[^A-Za-z0-9_.-]+")
# Plain scalars/keys cannot start with these YAML indicators; the fallback parser rejects them.
_UNSUPPORTED_PREFIX_CHARS = "&*!|>%@`]},"


class DriftError(ValueError):
    """A configuration problem that must fail closed without echoing values."""


def _safe_rel(path, root):
    try:
        return path.relative_to(root).as_posix()
    except ValueError:
        return path.name


def _safe_key(text):
    """Render a YAML key for findings without echoing arbitrary content."""
    return _UNSAFE_KEY_CHARS.sub("?", str(text))[:64] or "?"


def _read_text(path):
    try:
        return path.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as exc:
        raise DriftError(f"unreadable:{path.name}") from exc


def _load_yaml(text, label):
    try:
        import yaml  # type: ignore
    except ImportError:
        return _parse_yaml_fallback(text, label)
    try:
        return yaml.safe_load(text)
    except Exception as exc:
        # PyYAML error messages can include the offending value; never print them.
        raise DriftError(f"invalid-yaml:{label}") from None


def _strip_inline_comment(line):
    quote = None
    escaped = False
    for index, char in enumerate(line):
        if escaped:
            escaped = False
            continue
        if char == "\\" and quote == '"':
            escaped = True
            continue
        if quote:
            if char == quote:
                quote = None
            continue
        if char in ("'", '"'):
            quote = char
        elif char == "#" and (index == 0 or line[index - 1].isspace()):
            return line[:index].rstrip()
    return line.rstrip()


def _indent_of(line):
    return len(line) - len(line.lstrip(" "))


def _skip_flow_space(text, index):
    while index < len(text) and text[index] in " \t":
        index += 1
    return index


def _parse_flow_quoted(text, index, label):
    quote = text[index]
    if quote == "'":
        chars = []
        index += 1
        while index < len(text):
            char = text[index]
            if char == "'":
                if text[index + 1:index + 2] == "'":
                    chars.append("'")
                    index += 2
                    continue
                return "".join(chars), index + 1
            chars.append(char)
            index += 1
        raise DriftError(f"invalid-yaml:{label}")
    start = index
    index += 1
    escaped = False
    while index < len(text):
        char = text[index]
        if escaped:
            escaped = False
        elif char == "\\":
            escaped = True
        elif char == '"':
            try:
                return json.loads(text[start:index + 1]), index + 1
            except ValueError:
                raise DriftError(f"invalid-yaml:{label}") from None
        index += 1
    raise DriftError(f"invalid-yaml:{label}")


def _parse_flow_node(text, index, label):
    index = _skip_flow_space(text, index)
    if index >= len(text):
        raise DriftError(f"invalid-yaml:{label}")
    char = text[index]
    if char == "{":
        return _parse_flow_mapping(text, index, label)
    if char == "[":
        return _parse_flow_sequence(text, index, label)
    if char in ("'", '"'):
        return _parse_flow_quoted(text, index, label)
    if char in _UNSUPPORTED_PREFIX_CHARS:
        raise DriftError(f"invalid-yaml:{label}")
    start = index
    while index < len(text) and text[index] not in ",[]{}":
        index += 1
    token = text[start:index].strip()
    if not token or ": " in token or token.endswith(":"):
        raise DriftError(f"invalid-yaml:{label}")
    return _parse_scalar(token, label), index


def _parse_flow_mapping(text, index, label):
    mapping = {}
    index = _skip_flow_space(text, index + 1)
    if index < len(text) and text[index] == "}":
        return mapping, index + 1
    while True:
        index = _skip_flow_space(text, index)
        if index >= len(text):
            raise DriftError(f"invalid-yaml:{label}")
        char = text[index]
        if char in ("'", '"'):
            key, index = _parse_flow_quoted(text, index, label)
        elif char in "[{":
            raise DriftError(f"invalid-yaml:{label}")
        else:
            if char in _UNSUPPORTED_PREFIX_CHARS:
                raise DriftError(f"invalid-yaml:{label}")
            start = index
            while index < len(text) and text[index] not in ":,[]{}":
                index += 1
            token = text[start:index].strip()
            if not token or ": " in token:
                raise DriftError(f"invalid-yaml:{label}")
            key = _parse_scalar(token, label)
        index = _skip_flow_space(text, index)
        if index >= len(text) or text[index] != ":":
            raise DriftError(f"invalid-yaml:{label}")
        index = _skip_flow_space(text, index + 1)
        if index >= len(text):
            raise DriftError(f"invalid-yaml:{label}")
        if text[index] in ",}":
            value = None
        else:
            value, index = _parse_flow_node(text, index, label)
        mapping[key] = value
        index = _skip_flow_space(text, index)
        if index >= len(text):
            raise DriftError(f"invalid-yaml:{label}")
        if text[index] == ",":
            index = _skip_flow_space(text, index + 1)
            if index < len(text) and text[index] == "}":
                return mapping, index + 1
            continue
        if text[index] == "}":
            return mapping, index + 1
        raise DriftError(f"invalid-yaml:{label}")


def _parse_flow_sequence(text, index, label):
    items = []
    index = _skip_flow_space(text, index + 1)
    if index < len(text) and text[index] == "]":
        return items, index + 1
    while True:
        index = _skip_flow_space(text, index)
        if index >= len(text):
            raise DriftError(f"invalid-yaml:{label}")
        item, index = _parse_flow_node(text, index, label)
        items.append(item)
        index = _skip_flow_space(text, index)
        if index >= len(text):
            raise DriftError(f"invalid-yaml:{label}")
        if text[index] == ",":
            index = _skip_flow_space(text, index + 1)
            if index < len(text) and text[index] == "]":
                return items, index + 1
            continue
        if text[index] == "]":
            return items, index + 1
        raise DriftError(f"invalid-yaml:{label}")


def _parse_flow_value(text, label):
    """Parse a YAML flow collection from the conservative subset or fail closed."""
    index = _skip_flow_space(text, 0)
    if index >= len(text) or text[index] not in "[{":
        raise DriftError(f"invalid-yaml:{label}")
    value, index = _parse_flow_node(text, index, label)
    if _skip_flow_space(text, index) != len(text):
        raise DriftError(f"invalid-yaml:{label}")
    return value


def _parse_scalar(value, label):
    value = value.strip()
    if value == "":
        return None
    if value[0] in ("'", '"'):
        if len(value) >= 2 and value[-1] == value[0]:
            return value[1:-1]
        raise DriftError(f"invalid-yaml:{label}")
    if value in ("true", "True", "TRUE"):
        return True
    if value in ("false", "False", "FALSE"):
        return False
    if value in ("null", "Null", "NULL", "~"):
        return None
    if value[0] in _UNSUPPORTED_PREFIX_CHARS:
        raise DriftError(f"invalid-yaml:{label}")
    if value[0] in "[{":
        return _parse_flow_value(value, label)
    if re.fullmatch(r"[+-]?\d+", value):
        return int(value)
    return value


def _split_key_value(text):
    quote = None
    escaped = False
    for index, char in enumerate(text):
        if escaped:
            escaped = False
            continue
        if char == "\\" and quote == '"':
            escaped = True
            continue
        if quote:
            if char == quote:
                quote = None
            continue
        if char in ("'", '"'):
            quote = char
        elif char == ":" and (index + 1 == len(text) or text[index + 1].isspace()):
            return text[:index].strip(), text[index + 1:].strip()
    return None, None


def _parse_key(text, label):
    text = text.strip()
    if text[:1] in ("'", '"'):
        if len(text) >= 2 and text[-1] == text[0]:
            return text[1:-1]
        raise DriftError(f"invalid-yaml:{label}")
    if text[:1] in _UNSUPPORTED_PREFIX_CHARS:
        raise DriftError(f"invalid-yaml:{label}")
    return text


def _parse_yaml_fallback(text, label):
    """Small conservative YAML subset parser used only when PyYAML is absent.

    It intentionally supports only the structures used by this repository's
    governance/config files and fails closed on ambiguous or unsupported syntax.
    Flow-style mappings and sequences are parsed only when they stay within a
    strict subset (nested `{}`/`[]`, quoted or simple plain scalars, optional
    trailing comma); malformed or unsupported flow syntax raises `invalid-yaml`,
    matching the PyYAML path instead of silently treating flow text as a scalar.
    """
    lines = []
    for raw in text.splitlines():
        stripped = _strip_inline_comment(raw)
        if not stripped.strip():
            continue
        if "\t" in raw[:len(raw) - len(raw.lstrip())]:
            raise DriftError(f"invalid-yaml:{label}")
        indent = _indent_of(stripped)
        lines.append((indent, stripped.strip()))

    def parse_block(index, indent):
        if index >= len(lines) or lines[index][0] < indent:
            return None, index
        if lines[index][1][0] in "[{":
            value = _parse_flow_value(lines[index][1], label)
            return value, index + 1
        if lines[index][1].startswith("- "):
            items = []
            while index < len(lines) and lines[index][0] == indent and lines[index][1].startswith("- "):
                rest = lines[index][1][2:].strip()
                index += 1
                if rest == "":
                    if index < len(lines) and lines[index][0] > indent:
                        value, index = parse_block(index, lines[index][0])
                    else:
                        value = None
                elif rest[0] in "[{":
                    value = _parse_flow_value(rest, label)
                else:
                    key, val = _split_key_value(rest)
                    if key is None:
                        value = _parse_scalar(rest, label)
                    else:
                        key = _parse_key(key, label)
                        if val in ("|", ">", "|-", ">-", "|+", ">+"):
                            parts = []
                            while index < len(lines) and lines[index][0] > indent:
                                parts.append(lines[index][1])
                                index += 1
                            value = {"__block__": " ".join(parts), key: val}
                        else:
                            item = {}
                            if val == "":
                                if index < len(lines) and lines[index][0] > indent:
                                    item[key], index = parse_block(index, lines[index][0])
                                else:
                                    item[key] = None
                            else:
                                item[key] = _parse_scalar(val, label)
                            while index < len(lines) and lines[index][0] > indent:
                                child_indent, child_text = lines[index]
                                child_key, child_val = _split_key_value(child_text)
                                if child_key is None:
                                    raise DriftError(f"invalid-yaml:{label}")
                                child_key = _parse_key(child_key, label)
                                index += 1
                                if child_val == "":
                                    if index < len(lines) and lines[index][0] > child_indent:
                                        child_value, index = parse_block(index, lines[index][0])
                                    else:
                                        child_value = None
                                elif child_val in ("|", ">", "|-", ">-", "|+", ">+"):
                                    parts = []
                                    while index < len(lines) and lines[index][0] > child_indent:
                                        parts.append(lines[index][1])
                                        index += 1
                                    child_value = " ".join(parts)
                                else:
                                    child_value = _parse_scalar(child_val, label)
                                item[child_key] = child_value
                            value = item
                items.append(value)
            return items, index

        mapping = {}
        while index < len(lines) and lines[index][0] == indent:
            if lines[index][1][0] in "[{":
                raise DriftError(f"invalid-yaml:{label}")
            key, val = _split_key_value(lines[index][1])
            if key is None:
                raise DriftError(f"invalid-yaml:{label}")
            key = _parse_key(key, label)
            index += 1
            if val in ("|", ">", "|-", ">-", "|+", ">+"):
                parts = []
                while index < len(lines) and lines[index][0] > indent:
                    parts.append(lines[index][1])
                    index += 1
                value = " ".join(parts)
            elif val == "":
                if index < len(lines) and lines[index][0] > indent:
                    value, index = parse_block(index, lines[index][0])
                else:
                    value = None
            else:
                value = _parse_scalar(val, label)
            mapping[key] = value
        return mapping, index

    if not lines:
        return None
    value, index = parse_block(0, lines[0][0])
    if index != len(lines):
        raise DriftError(f"invalid-yaml:{label}")
    return value


def _is_reparse_point(path):
    try:
        info = path.lstat()
    except OSError:
        return True
    return bool(getattr(info, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0))


def _inside_root(root, path):
    try:
        path.resolve().relative_to(root.resolve())
        return not _is_reparse_point(path)
    except (OSError, ValueError):
        return False


def _git(root, args):
    env = {key: value for key, value in os.environ.items() if key not in GIT_ENV_BLOCKLIST}
    env["GIT_OPTIONAL_LOCKS"] = "0"
    return subprocess.run(
        ["git", "--no-replace-objects", "-C", str(root), *args],
        capture_output=True,
        env=env,
        timeout=30,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )


def _tracked_files(root):
    """Return tracked paths, or None when root is not a Git worktree root."""
    try:
        top = _git(root, ["rev-parse", "--show-toplevel"])
    except (OSError, subprocess.SubprocessError):
        return None
    if top.returncode != 0:
        return None
    try:
        top_path = Path(top.stdout.decode("utf-8", errors="replace").strip()).resolve()
        if os.path.normcase(str(top_path)) != os.path.normcase(str(root.resolve())):
            return None
        result = _git(root, ["ls-files", "-z"])
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    if result.returncode != 0:
        return None
    return [part for part in result.stdout.decode("utf-8", errors="replace").split("\0") if part]


def _walk_files(root):
    found = []
    for current, dirs, files in os.walk(root, followlinks=False):
        dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS)
        for name in sorted(files):
            found.append((Path(current) / name).relative_to(root).as_posix())
    return found


def _candidate_files(root, suffixes=None, names=None, paths=None):
    if paths is None:
        tracked = _tracked_files(root)
        paths = tracked if tracked is not None else _walk_files(root)
    result = []
    for rel in paths:
        path = root / rel
        if not _inside_root(root, path) or not path.is_file():
            continue
        if names and path.name not in names:
            continue
        if suffixes and path.suffix.lower() not in suffixes:
            continue
        result.append(path)
    return sorted(result, key=lambda item: _safe_rel(item, root))


def _load_governance_yaml(path, label):
    data = _load_yaml(_read_text(path), label)
    if not isinstance(data, dict):
        raise DriftError(f"invalid-structure:{label}")
    return data


def check_dependabot_coverage(root, apps):
    path = root / ".github" / "dependabot.yml"
    if not path.is_file():
        return [".github/dependabot.yml:missing"]
    data = _load_governance_yaml(path, ".github/dependabot.yml")
    if data.get("version") != 2 or not isinstance(data.get("updates"), list):
        raise DriftError("invalid-structure:.github/dependabot.yml")
    directories = set()
    for entry in data["updates"]:
        if not isinstance(entry, dict) or not isinstance(entry.get("directory"), str):
            raise DriftError("invalid-structure:.github/dependabot.yml")
        ecosystem = entry.get("package-ecosystem")
        if not isinstance(ecosystem, str) or not ecosystem.strip():
            raise DriftError("invalid-structure:.github/dependabot.yml")
        directories.add(entry["directory"].rstrip("/") or "/")
    findings = []
    for app in apps:
        expected = f"/apps/{app}"
        if expected not in directories:
            findings.append(f".github/dependabot.yml:missing-directory:{expected}")
    return findings


def _codeowners_pattern_matches(pattern, app):
    target = f"apps/{app}/"
    pattern = pattern.strip()
    if not pattern or pattern.startswith("#"):
        return False
    if pattern.startswith("!"):
        return False
    # CODEOWNERS paths are repository-relative and may omit the leading slash.
    normalized = pattern.lstrip("/")
    if normalized.endswith("/"):
        normalized += "**"
    regex = []
    index = 0
    while index < len(normalized):
        char = normalized[index]
        if char == "*":
            if index + 1 < len(normalized) and normalized[index + 1] == "*":
                regex.append(".*")
                index += 2
                continue
            regex.append("[^/]*")
        elif char == "?":
            regex.append("[^/]")
        else:
            regex.append(re.escape(char))
        index += 1
    return re.fullmatch("".join(regex), target) is not None


def check_codeowners_coverage(root, apps):
    path = root / ".github" / "CODEOWNERS"
    if not path.is_file():
        return [".github/CODEOWNERS:missing"]
    lines = _read_text(path).splitlines()
    patterns = []
    for raw in lines:
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        parts = line.split()
        if len(parts) < 2 or not CODEOWNER_TOKEN.search(line):
            raise DriftError("invalid-structure:.github/CODEOWNERS")
        patterns.append(parts[0])
    findings = []
    for app in apps:
        explicit = any(_codeowners_pattern_matches(pattern, app) for pattern in patterns)
        if not explicit:
            findings.append(f".github/CODEOWNERS:missing-directory:/apps/{app}/")
    return findings


def _walk_mapping_keys(value, path="$"):
    if isinstance(value, dict):
        for key, child in value.items():
            child_path = f"{path}.{_safe_key(key)}" if path != "$" else _safe_key(key)
            if key == "apiKey":
                yield child_path
            yield from _walk_mapping_keys(child, child_path)
    elif isinstance(value, list):
        for index, child in enumerate(value):
            yield from _walk_mapping_keys(child, f"{path}[{index}]")


def _find_api_key_findings(root, files):
    findings = []
    for path in files:
        rel = _safe_rel(path, root)
        data = _load_yaml(_read_text(path), rel)
        for key_path in _walk_mapping_keys(data):
            findings.append(f"plaintext-apiKey:{rel}:{key_path}")
    return findings


def _is_sf_config(data):
    if not isinstance(data, dict):
        return False
    return data.get("kind") == "FactoryConfig" or isinstance(data.get("runtime"), dict)


def _transport_findings(rel, data):
    findings = []
    runtime = data.get("runtime")
    if not isinstance(runtime, dict):
        findings.append(f"invalid-structure:{rel}:runtime")
        return findings
    if "transportMode" not in runtime:
        findings.append(f"invalid-transportMode:{rel}:runtime.transportMode:missing")
        return findings
    mode = runtime.get("transportMode")
    if not isinstance(mode, str) or mode not in ALLOWED_TRANSPORT_MODES:
        findings.append(f"invalid-transportMode:{rel}:runtime.transportMode")
        return findings

    providers = data.get("providers")
    if providers is not None:
        if not isinstance(providers, dict):
            findings.append(f"invalid-structure:{rel}:providers")
            return findings
        kinds = set()
        for provider_id, provider in providers.items():
            safe_id = _safe_key(provider_id)
            if not isinstance(provider, dict) or not isinstance(provider.get("kind"), str):
                findings.append(f"invalid-structure:{rel}:providers.{safe_id}")
                continue
            kind = provider["kind"]
            kinds.add(kind)
            if mode == "aether-hub" and kind in LOCAL_TRACK_KINDS:
                findings.append(
                    f"single-track-mixed:{rel}:providers.{safe_id}.kind={kind} with runtime.transportMode=aether-hub"
                )
            elif mode == "local-only" and kind in HUB_TRACK_KINDS:
                findings.append(
                    f"single-track-mixed:{rel}:providers.{safe_id}.kind={kind} with runtime.transportMode=local-only"
                )
        local_kinds = kinds & LOCAL_TRACK_KINDS
        if local_kinds and kinds & HUB_TRACK_KINDS:
            listed = ",".join(sorted(local_kinds))
            findings.append(f"single-track-mixed:{rel}:providers mixes {listed} with aether-a2a")
    return findings


def check_factory_configs(root, files):
    findings = []
    for path in files:
        rel = _safe_rel(path, root)
        data = _load_yaml(_read_text(path), rel)
        named = path.name.lower() in FACTORY_CONFIG_NAMES
        if data is None:
            if named:
                findings.append(f"invalid-structure:{rel}:empty")
            continue
        if not isinstance(data, dict):
            raise DriftError(f"invalid-structure:{rel}")
        if not named and not _is_sf_config(data):
            continue
        findings.extend(_transport_findings(rel, data))
        units = data.get("decisionUnits")
        if units is not None:
            if not isinstance(units, dict):
                findings.append(f"invalid-structure:{rel}:decisionUnits")
            else:
                for unit_id, unit in units.items():
                    safe_id = _safe_key(unit_id)
                    if not isinstance(unit, dict):
                        findings.append(f"invalid-structure:{rel}:decisionUnits.{safe_id}")
                        continue
                    kind = unit.get("kind")
                    if not isinstance(kind, str) or not kind:
                        findings.append(f"invalid-structure:{rel}:decisionUnits.{safe_id}.kind")
    return findings


def _candidate_config_files(root, paths=None):
    if paths is None:
        tracked = _tracked_files(root)
        paths = tracked if tracked is not None else _walk_files(root)
    result = []
    for rel in paths:
        path = root / rel
        if path.suffix.lower() not in FORBIDDEN_YAML_EXTENSIONS:
            continue
        if not _inside_root(root, path) or not path.is_file():
            continue
        if path.name.lower() in FACTORY_CONFIG_NAMES or rel.startswith("apps/"):
            result.append(path)
    return sorted(result, key=lambda item: _safe_rel(item, root))


def check_apps_coverage(root):
    apps_dir = root / "apps"
    if not apps_dir.is_dir():
        raise DriftError("invalid-structure:apps")
    apps = sorted(path.name for path in apps_dir.iterdir() if path.is_dir() and _inside_root(root, path))
    if not apps:
        raise DriftError("invalid-structure:apps:empty")
    findings = []
    findings.extend(check_dependabot_coverage(root, apps))
    findings.extend(check_codeowners_coverage(root, apps))
    return findings


def _scannable_paths(root):
    """Tracked (or walked) YAML paths, without generated lockfiles or oversized files."""
    tracked = _tracked_files(root)
    paths = tracked if tracked is not None else _walk_files(root)
    selected = []
    for rel in paths:
        path = root / rel
        if path.suffix.lower() not in FORBIDDEN_YAML_EXTENSIONS or path.name.lower() in LOCK_FILE_NAMES:
            continue
        if not path.is_file():
            continue
        try:
            size = path.stat().st_size
        except OSError as exc:
            raise DriftError(f"unreadable:{_safe_rel(path, root)}") from exc
        if size > MAX_YAML_BYTES:
            raise DriftError(f"oversize:{_safe_rel(path, root)}")
        selected.append(rel)
    return selected


def check_repository(root):
    root = root.resolve()
    findings = []
    findings.extend(check_apps_coverage(root))

    paths = _scannable_paths(root)
    yaml_files = _candidate_files(root, suffixes=FORBIDDEN_YAML_EXTENSIONS, paths=paths)
    findings.extend(_find_api_key_findings(root, yaml_files))

    config_files = _candidate_config_files(root, paths=paths)
    findings.extend(check_factory_configs(root, config_files))
    return findings


def _render_text(findings):
    if not findings:
        return "config drift check: ok"
    return "config drift check: failed\n" + "\n".join(f"- {finding}" for finding in findings)


def _glob_match(path, pattern):
    parts = []
    for char in pattern:
        if char == "*":
            parts.append("[^/]*")
        elif char == "?":
            parts.append("[^/]")
        else:
            parts.append(re.escape(char))
    return re.fullmatch("".join(parts), path) is not None


def _inventory_category(path):
    for pattern, category in COMPARE_INVENTORY:
        if _glob_match(path, pattern):
            return category
    return None


def _require_git_root(root):
    if not root.is_dir():
        raise DriftError("invalid-root")
    try:
        top = _git(root, ["rev-parse", "--show-toplevel"])
    except (OSError, subprocess.SubprocessError) as exc:
        raise DriftError("git-unavailable") from exc
    if top.returncode != 0:
        raise DriftError("not-a-git-repository")
    try:
        top_path = Path(top.stdout.decode("utf-8").strip()).resolve()
        resolved_root = root.resolve()
    except (OSError, UnicodeDecodeError) as exc:
        raise DriftError("invalid-git-output:top") from exc
    if os.path.normcase(str(top_path)) != os.path.normcase(str(resolved_root)):
        raise DriftError("not-a-git-root")
    return resolved_root


def _resolve_commit(root, rev, label):
    if not isinstance(rev, str) or not SHA_PATTERN.fullmatch(rev):
        raise DriftError(f"invalid-sha:{label}")
    try:
        result = _git(root, ["rev-parse", "--verify", "--quiet", f"{rev.lower()}^{{commit}}"])
    except (OSError, subprocess.SubprocessError) as exc:
        raise DriftError("git-unavailable") from exc
    if result.returncode != 0:
        raise DriftError(f"unknown-commit:{label}")
    resolved = result.stdout.decode("ascii", errors="replace").strip()
    if not re.fullmatch(r"[0-9a-f]{40}", resolved):
        raise DriftError(f"invalid-git-output:{label}")
    return resolved


def _inventory_entries(root, commit):
    try:
        result = _git(root, ["ls-tree", "-r", "-l", "-z", commit])
    except (OSError, subprocess.SubprocessError) as exc:
        raise DriftError("git-unavailable") from exc
    if result.returncode != 0:
        raise DriftError("git-ls-tree")
    try:
        raw = result.stdout.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise DriftError("invalid-git-output:ls-tree") from exc
    entries = {}
    for record in raw.split("\0"):
        if not record:
            continue
        meta, separator, path = record.partition("\t")
        if not separator:
            raise DriftError("invalid-git-output:ls-tree")
        fields = meta.split()
        if len(fields) != 4:
            raise DriftError("invalid-git-output:ls-tree")
        mode, kind, oid, size_text = fields
        if _inventory_category(path) is None:
            continue
        if kind != "blob" or mode not in {"100644", "100755"}:
            raise DriftError(f"unsupported-entry:{path}")
        try:
            size = int(size_text)
        except ValueError as exc:
            raise DriftError(f"invalid-git-output:{path}") from exc
        if size < 0 or size > MAX_COMPARE_BYTES:
            raise DriftError(f"oversize:{path}")
        entries[path] = (oid, size)
    return entries


def _blob_sha256(root, oid, size, path):
    try:
        result = _git(root, ["cat-file", "blob", oid])
    except (OSError, subprocess.SubprocessError) as exc:
        raise DriftError("git-unavailable") from exc
    if result.returncode != 0 or len(result.stdout) != size:
        raise DriftError(f"unreadable-blob:{path}")
    return hashlib.sha256(result.stdout).hexdigest()


def compare_commits(root, base, head):
    root = _require_git_root(Path(root))
    base_commit = _resolve_commit(root, base, "base")
    head_commit = _resolve_commit(root, head, "head")
    base_entries = _inventory_entries(root, base_commit)
    head_entries = base_entries if head_commit == base_commit else _inventory_entries(root, head_commit)
    paths = sorted(set(base_entries) | set(head_entries))
    if not paths:
        raise DriftError("inventory-empty")
    files = []
    affected = []
    for path in paths:
        before = base_entries.get(path)
        after = head_entries.get(path)
        if before is not None and after is not None and before[0] == after[0]:
            before_hash = _blob_sha256(root, before[0], before[1], path)
            after_hash = before_hash
        else:
            before_hash = _blob_sha256(root, before[0], before[1], path) if before else None
            after_hash = _blob_sha256(root, after[0], after[1], path) if after else None
        if before_hash is None:
            status = "added"
        elif after_hash is None:
            status = "removed"
        elif before_hash == after_hash:
            status = "unchanged"
        else:
            status = "changed"
        files.append({
            "path": path,
            "category": _inventory_category(path),
            "status": status,
            "before_sha256": before_hash,
            "after_sha256": after_hash,
        })
        if status != "unchanged":
            affected.append(path)
    return {
        "ok": not affected,
        "errors": [],
        "findings": [],
        "mode": "compare",
        "base": base_commit,
        "head": head_commit,
        "conclusion": "no-drift" if not affected else "drift",
        "affected": affected,
        "files": files,
    }


def _render_compare_text(report):
    header = (
        f"config drift compare: ok base={report['base']} head={report['head']} "
        f"files={len(report['files'])} affected=0"
    )
    if not report["ok"]:
        header = (
            f"config drift compare: drift base={report['base']} head={report['head']} "
            f"files={len(report['files'])} affected={len(report['affected'])}"
        )
    lines = [header]
    for item in report["files"]:
        if item["status"] == "unchanged":
            continue
        lines.append(
            f"- {item['status']}: {item['path']} ({item['category']}) "
            f"sha256 {item['before_sha256'] or 'none'} -> {item['after_sha256'] or 'none'}"
        )
    return "\n".join(lines)


def main(argv=None):
    parser = argparse.ArgumentParser(description="Read-only config drift self-check")
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1],
                        help="repository root to inspect")
    parser.add_argument("--json", action="store_true", help="emit machine-readable JSON")
    parser.add_argument("--base", help="base commit SHA for --base/--head comparison mode")
    parser.add_argument("--head", help="head commit SHA for --base/--head comparison mode")
    args = parser.parse_args(argv)
    root = args.root
    compare_mode = args.base is not None or args.head is not None
    try:
        if compare_mode:
            if args.base is None or args.head is None:
                raise DriftError("usage:base-head-pair")
            report = compare_commits(root, args.base, args.head)
        else:
            if not root.is_dir():
                raise DriftError("invalid-root")
            findings = check_repository(root)
    except DriftError as exc:
        if args.json:
            print(json.dumps({"ok": False, "errors": [str(exc)], "findings": []}, sort_keys=True))
        else:
            print(f"config drift check: error: {exc}")
        return 2
    except (OSError, RecursionError):
        if args.json:
            print(json.dumps({"ok": False, "errors": ["environment"], "findings": []}, sort_keys=True))
        else:
            print("config drift check: error: environment")
        return 2
    if compare_mode:
        if args.json:
            print(json.dumps(report, sort_keys=True))
        else:
            print(_render_compare_text(report))
        return 0 if report["ok"] else 1
    if args.json:
        print(json.dumps({"ok": not findings, "errors": [], "findings": findings}, sort_keys=True))
    else:
        print(_render_text(findings))
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
