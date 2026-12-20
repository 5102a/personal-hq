"""Config drift self-check tests on synthetic repositories. No network, no repository writes."""
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from contextlib import nullcontext, redirect_stdout
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import check_config_drift as drift

sys.path.insert(0, str(Path(__file__).resolve().parent))
from local_scratch import local_scratch

APPS = ("alpha", "beta")
PLAIN_VALUE = "plaintext-placeholder-not-a-real-credential"


def write_dependabot(root, apps=APPS):
    entries = "".join(
        '  - package-ecosystem: "npm"\n'
        f'    directory: "/apps/{app}"\n'
        '    schedule:\n'
        '      interval: "weekly"\n'
        for app in apps
    )
    (root / ".github" / "dependabot.yml").write_text("version: 2\nupdates:\n" + entries, encoding="utf-8")


def write_codeowners(root, apps=APPS):
    lines = ["* @owner"] + [f"/apps/{app}/ @owner" for app in apps]
    (root / ".github" / "CODEOWNERS").write_text("\n".join(lines) + "\n", encoding="utf-8")


def write_factory(root, mode="aether-hub", kinds=("aether-a2a",), runtime=None):
    block = runtime if runtime is not None else f"  transportMode: {mode}\n"
    providers = "".join(f"  provider-{index}:\n    kind: {kind}\n" for index, kind in enumerate(kinds))
    (root / "apps" / "alpha" / "factory.yaml").write_text(
        "apiVersion: software-factory/v1\n"
        "kind: FactoryConfig\n"
        "runtime:\n" + block +
        "providers:\n" + providers,
        encoding="utf-8",
    )


def build_fixture(root):
    (root / ".github").mkdir(parents=True, exist_ok=True)
    for app in APPS:
        (root / "apps" / app).mkdir(parents=True, exist_ok=True)
    write_dependabot(root)
    write_codeowners(root)
    write_factory(root)


def git(root, *args):
    return subprocess.run(
        ["git", "--no-replace-objects", "-C", str(root), *args],
        capture_output=True,
        timeout=120,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )


def write_files(root, files):
    for rel, text in files.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8", newline="\n")


class FixtureCase(unittest.TestCase):
    """Synthetic repository; Git discovery is fenced so scans use the filesystem."""

    def setUp(self):
        temp = local_scratch() if sys.platform == "win32" else tempfile.TemporaryDirectory()
        self.root = Path(self.enterContext(temp))
        self.enterContext(patch.dict(os.environ, {"GIT_CEILING_DIRECTORIES": str(self.root)}))
        build_fixture(self.root)

    def run_cli(self, *args):
        stream = io.StringIO()
        with redirect_stdout(stream):
            code = drift.main(["--root", str(self.root), *args])
        return code, stream.getvalue()


class CoverageTests(FixtureCase):
    def test_clean_repository_passes(self):
        self.assertEqual(drift.check_repository(self.root), [])
        code, output = self.run_cli()
        self.assertEqual(code, 0)
        self.assertEqual(output.strip(), "config drift check: ok")

    def test_missing_dependabot_directory(self):
        write_dependabot(self.root, apps=("alpha",))
        findings = drift.check_repository(self.root)
        self.assertEqual(findings, [".github/dependabot.yml:missing-directory:/apps/beta"])
        code, output = self.run_cli()
        self.assertEqual(code, 1)
        self.assertIn(".github/dependabot.yml:missing-directory:/apps/beta", output)

    def test_missing_codeowners_directory(self):
        write_codeowners(self.root, apps=("alpha",))
        findings = drift.check_repository(self.root)
        self.assertEqual(findings, [".github/CODEOWNERS:missing-directory:/apps/beta/"])

    def test_wildcard_codeowners_is_not_explicit_coverage(self):
        (self.root / ".github" / "CODEOWNERS").write_text("* @owner\n", encoding="utf-8")
        findings = drift.check_repository(self.root)
        self.assertEqual(
            findings,
            [
                ".github/CODEOWNERS:missing-directory:/apps/alpha/",
                ".github/CODEOWNERS:missing-directory:/apps/beta/",
            ],
        )

    def test_missing_governance_files(self):
        for name in (".github/dependabot.yml", ".github/CODEOWNERS"):
            with self.subTest(missing=name):
                (self.root / name).unlink()
                findings = drift.check_repository(self.root)
                self.assertEqual(findings, [f"{name}:missing"])
                build_fixture(self.root)


class SingleTrackTests(FixtureCase):
    def test_mixing_local_and_hub_providers(self):
        for mode, kinds, offender in (
            ("aether-hub", ("aether-a2a", "local-cli"), "local-cli"),
            ("local-only", ("local-cli", "aether-a2a"), "aether-a2a"),
        ):
            with self.subTest(mode=mode):
                write_factory(self.root, mode=mode, kinds=kinds)
                findings = drift.check_repository(self.root)
                self.assertIn(
                    f"single-track-mixed:apps/alpha/factory.yaml:providers.provider-1.kind={offender}"
                    f" with runtime.transportMode={mode}",
                    findings,
                )
                self.assertIn(
                    "single-track-mixed:apps/alpha/factory.yaml:providers mixes local-cli with aether-a2a",
                    findings,
                )
                self.assertEqual(self.run_cli()[0], 1)

    def test_cli_agent_kind_breaks_aether_hub_track(self):
        write_factory(self.root, mode="aether-hub", kinds=("aether-a2a", "cli-agent"))
        self.assertEqual(
            drift.check_repository(self.root),
            [
                "single-track-mixed:apps/alpha/factory.yaml:providers.provider-1.kind=cli-agent"
                " with runtime.transportMode=aether-hub",
                "single-track-mixed:apps/alpha/factory.yaml:providers mixes cli-agent with aether-a2a",
            ],
        )

    def test_invalid_transport_mode(self):
        for runtime, expected in (
            ("  transportMode: dual-track\n", "invalid-transportMode:apps/alpha/factory.yaml:runtime.transportMode"),
            ("  silentExecMode: auto\n",
             "invalid-transportMode:apps/alpha/factory.yaml:runtime.transportMode:missing"),
        ):
            with self.subTest(runtime=runtime):
                write_factory(self.root, runtime=runtime)
                self.assertEqual(drift.check_repository(self.root), [expected])
                self.assertEqual(self.run_cli()[0], 1)

    def test_runtime_must_be_a_mapping(self):
        (self.root / "apps" / "alpha" / "factory.yaml").write_text(
            "kind: FactoryConfig\nruntime: aether-hub\n", encoding="utf-8")
        self.assertEqual(
            drift.check_repository(self.root),
            ["invalid-structure:apps/alpha/factory.yaml:runtime"],
        )


class CredentialTests(FixtureCase):
    def test_plaintext_api_key_reports_key_path_only(self):
        (self.root / "apps" / "beta" / "settings.yaml").write_text(
            "provider:\n"
            f'  apiKey: "{PLAIN_VALUE}"\n'
            '  apiKeyEnv: "PA_API_KEY"\n',
            encoding="utf-8",
        )
        findings = drift.check_repository(self.root)
        self.assertEqual(findings, ["plaintext-apiKey:apps/beta/settings.yaml:provider.apiKey"])
        for args in ((), ("--json",)):
            with self.subTest(args=args):
                code, output = self.run_cli(*args)
                self.assertEqual(code, 1)
                self.assertNotIn(PLAIN_VALUE, output)
        payload = json.loads(self.run_cli("--json")[1])
        self.assertEqual(payload, {"ok": False, "errors": [], "findings": findings})

    def test_api_key_inside_sequence(self):
        (self.root / "apps" / "beta" / "agents.yaml").write_text(
            "agents:\n"
            f'  - name: one\n    apiKey: "{PLAIN_VALUE}"\n',
            encoding="utf-8",
        )
        findings = drift.check_repository(self.root)
        self.assertIn("plaintext-apiKey:apps/beta/agents.yaml:agents[0].apiKey", findings)
        self.assertNotIn(PLAIN_VALUE, self.run_cli("--json")[1])


class FailClosedTests(FixtureCase):
    def test_unknown_structures_fail_closed(self):
        cases = (
            (".github/dependabot.yml", "version: 1\nupdates: []\n",
             "invalid-structure:.github/dependabot.yml"),
            (".github/dependabot.yml", "version: 2\nupdates: [\n",
             "invalid-yaml:.github/dependabot.yml"),
            (".github/CODEOWNERS", "/apps/alpha/\n",
             "invalid-structure:.github/CODEOWNERS"),
            ("apps/alpha/factory.yaml", "- kind: FactoryConfig\n",
             "invalid-structure:apps/alpha/factory.yaml"),
        )
        for rel, text, expected in cases:
            with self.subTest(rel=rel, text=text):
                build_fixture(self.root)
                (self.root / rel).write_text(text, encoding="utf-8")
                with self.assertRaises(drift.DriftError) as caught:
                    drift.check_repository(self.root)
                self.assertEqual(str(caught.exception), expected)
                code, output = self.run_cli("--json")
                self.assertEqual(code, 2)
                self.assertEqual(
                    json.loads(output),
                    {"ok": False, "errors": [expected], "findings": []},
                )

    def test_empty_factory_config_is_reported(self):
        (self.root / "apps" / "alpha" / "factory.yaml").write_text("# nothing here\n", encoding="utf-8")
        self.assertEqual(
            drift.check_repository(self.root),
            ["invalid-structure:apps/alpha/factory.yaml:empty"],
        )

    def test_missing_apps_directory(self):
        shutil.rmtree(self.root / "apps")
        with self.assertRaises(drift.DriftError) as caught:
            drift.check_repository(self.root)
        self.assertEqual(str(caught.exception), "invalid-structure:apps")
        self.assertEqual(self.run_cli()[0], 2)

    def test_unknown_root_is_a_usage_error(self):
        stream = io.StringIO()
        with redirect_stdout(stream):
            code = drift.main(["--root", str(self.root / "absent")])
        self.assertEqual(code, 2)


class ParserFallbackTests(FixtureCase):
    def test_checks_hold_without_pyyaml(self):
        with patch.dict(sys.modules, {"yaml": None}):
            self.assertEqual(drift.check_repository(self.root), [])
            write_factory(self.root, mode="local-only", kinds=("local-cli", "aether-a2a"))
            self.assertIn(
                "single-track-mixed:apps/alpha/factory.yaml:providers mixes local-cli with aether-a2a",
                drift.check_repository(self.root),
            )
            (self.root / "apps" / "beta" / "settings.yaml").write_text(
                f'provider:\n  apiKey: "{PLAIN_VALUE}"\n', encoding="utf-8")
            self.assertIn(
                "plaintext-apiKey:apps/beta/settings.yaml:provider.apiKey",
                drift.check_repository(self.root),
            )

    def test_tab_indentation_is_rejected(self):
        with patch.dict(sys.modules, {"yaml": None}):
            (self.root / ".github" / "dependabot.yml").write_text(
                "version: 2\nupdates:\n\t- package-ecosystem: \"npm\"\n", encoding="utf-8")
            with self.assertRaises(drift.DriftError) as caught:
                drift.check_repository(self.root)
            self.assertEqual(str(caught.exception), "invalid-yaml:.github/dependabot.yml")


def _pyyaml_available():
    try:
        import yaml  # type: ignore  # noqa: F401
    except ImportError:
        return False
    return True


class FlowStyleTests(FixtureCase):
    PARSER_MODES = ("pyyaml", "fallback")

    def parser_context(self, mode):
        if mode == "pyyaml":
            if not _pyyaml_available():
                self.skipTest("PyYAML is not importable; pyyaml mode explicitly skipped")
            return nullcontext()
        if mode == "fallback":
            return patch.dict(sys.modules, {"yaml": None})
        raise AssertionError(f"unknown parser mode: {mode}")

    def reset_fixture(self):
        for name in ("apps", ".github"):
            path = self.root / name
            if path.exists():
                shutil.rmtree(path)
        build_fixture(self.root)

    def assert_cli(self, code_expected, errors=(), findings=()):
        code, output = self.run_cli("--json")
        self.assertEqual(code, code_expected)
        self.assertEqual(
            json.loads(output),
            {"ok": code_expected == 0, "errors": list(errors), "findings": list(findings)},
        )

    def test_flow_mapping_api_key_matches_across_parsers(self):
        cases = (
            (f'provider: {{apiKey: "{PLAIN_VALUE}"}}\n', "provider.apiKey"),
            (f'provider: {{"apiKey": "{PLAIN_VALUE}"}}\n', "provider.apiKey"),
            (f'provider:\n  "apiKey": "{PLAIN_VALUE}"\n', "provider.apiKey"),
            (f'agents:\n  - {{apiKey: "{PLAIN_VALUE}"}}\n', "agents[0].apiKey"),
        )
        for text, key_path in cases:
            (self.root / "apps" / "beta" / "settings.yaml").write_text(text, encoding="utf-8")
            for mode in self.PARSER_MODES:
                with self.subTest(text=text, mode=mode):
                    with self.parser_context(mode):
                        findings = drift.check_repository(self.root)
                        self.assertEqual(
                            findings, [f"plaintext-apiKey:apps/beta/settings.yaml:{key_path}"])
                        code, output = self.run_cli("--json")
                        self.assertEqual(code, 1)
                        self.assertNotIn(PLAIN_VALUE, output)

    def test_flow_provider_mapping_detects_mixed_track(self):
        (self.root / "apps" / "alpha" / "factory.yaml").write_text(
            "kind: FactoryConfig\n"
            "runtime: {transportMode: aether-hub}\n"
            "providers: {p1: {kind: local-cli}, p2: {kind: aether-a2a}}\n",
            encoding="utf-8",
        )
        expected = [
            "single-track-mixed:apps/alpha/factory.yaml:"
            "providers.p1.kind=local-cli with runtime.transportMode=aether-hub",
            "single-track-mixed:apps/alpha/factory.yaml:"
            "providers mixes local-cli with aether-a2a",
        ]
        for mode in self.PARSER_MODES:
            with self.subTest(mode=mode):
                with self.parser_context(mode):
                    self.assertEqual(drift.check_repository(self.root), expected)
                    self.assert_cli(1, findings=expected)

    def test_malformed_flow_structure_fails_closed(self):
        cases = (
            ("apps/beta/settings.yaml", f'provider: {{apiKey: "{PLAIN_VALUE}"\n',
             "invalid-yaml:apps/beta/settings.yaml"),
            ("apps/beta/settings.yaml", 'provider: {apiKey: [1, 2\n',
             "invalid-yaml:apps/beta/settings.yaml"),
            (".github/dependabot.yml", "version: 2\nupdates: [\n",
             "invalid-yaml:.github/dependabot.yml"),
        )
        for rel, text, expected in cases:
            self.reset_fixture()
            (self.root / rel).write_text(text, encoding="utf-8")
            for mode in self.PARSER_MODES:
                with self.subTest(rel=rel, text=text, mode=mode):
                    with self.parser_context(mode):
                        with self.assertRaises(drift.DriftError) as caught:
                            drift.check_repository(self.root)
                        self.assertEqual(str(caught.exception), expected)
                        self.assert_cli(2, errors=(expected,))

    def test_root_flow_documents_match_across_parsers(self):
        cases = (
            (".github/settings.yml", f'{{"provider": {{"apiKey": "{PLAIN_VALUE}"}}}}\n',
             1, (), ("plaintext-apiKey:.github/settings.yml:provider.apiKey",)),
            (".github/settings.yml", f'[{{"apiKey": "{PLAIN_VALUE}"}}]\n',
             1, (), ("plaintext-apiKey:.github/settings.yml:$[0].apiKey",)),
            (".github/settings.yml", f'[{{"foo": 1}}, {{"apiKey": "{PLAIN_VALUE}"}}]\n',
             1, (), ("plaintext-apiKey:.github/settings.yml:$[1].apiKey",)),
            (".github/settings.yml", "{}\n", 0, (), ()),
            (".github/settings.yml", "[]\n", 0, (), ()),
            ("apps/beta/settings.yaml", "[]\n",
             2, ("invalid-structure:apps/beta/settings.yaml",), ()),
            ("apps/alpha/factory.yaml",
             '{"kind": "FactoryConfig", "runtime": {"transportMode": "aether-hub"}, '
             '"providers": {"p1": {"kind": "local-cli"}}}\n',
             1, (), ("single-track-mixed:apps/alpha/factory.yaml:"
                     "providers.p1.kind=local-cli with runtime.transportMode=aether-hub",)),
        )
        for rel, text, code_expected, errors, findings in cases:
            self.reset_fixture()
            (self.root / rel).write_text(text, encoding="utf-8")
            for mode in self.PARSER_MODES:
                with self.subTest(rel=rel, text=text, mode=mode):
                    with self.parser_context(mode):
                        if errors:
                            with self.assertRaises(drift.DriftError) as caught:
                                drift.check_repository(self.root)
                            self.assertEqual(str(caught.exception), errors[0])
                        else:
                            self.assertEqual(drift.check_repository(self.root), list(findings))
                        self.assert_cli(code_expected, errors=errors, findings=findings)
                        code, output = self.run_cli("--json")
                        self.assertEqual(code, code_expected)
                        self.assertNotIn(PLAIN_VALUE, output)

    def test_block_anchor_tag_alias_fail_closed_or_detected(self):
        path = "apps/beta/settings.yaml"
        cases = (
            (f'provider: &a {{apiKey: "{PLAIN_VALUE}"}}\n', {
                "pyyaml": (1, (), (f"plaintext-apiKey:{path}:provider.apiKey",)),
                "fallback": (2, (f"invalid-yaml:{path}",), ()),
            }),
            (f'provider: !!map {{apiKey: "{PLAIN_VALUE}"}}\n', {
                "pyyaml": (1, (), (f"plaintext-apiKey:{path}:provider.apiKey",)),
                "fallback": (2, (f"invalid-yaml:{path}",), ()),
            }),
            ("provider: *a\n", {
                "pyyaml": (2, (f"invalid-yaml:{path}",), ()),
                "fallback": (2, (f"invalid-yaml:{path}",), ()),
            }),
            (f'base: &a {{apiKey: "{PLAIN_VALUE}"}}\nprovider: *a\n', {
                "pyyaml": (1, (), (
                    f"plaintext-apiKey:{path}:base.apiKey",
                    f"plaintext-apiKey:{path}:provider.apiKey",
                )),
                "fallback": (2, (f"invalid-yaml:{path}",), ()),
            }),
            (f'provider:\n  !!str apiKey: "{PLAIN_VALUE}"\n', {
                "pyyaml": (1, (), (f"plaintext-apiKey:{path}:provider.apiKey",)),
                "fallback": (2, (f"invalid-yaml:{path}",), ()),
            }),
            (f'provider: &a\n  apiKey: "{PLAIN_VALUE}"\n', {
                "pyyaml": (1, (), (f"plaintext-apiKey:{path}:provider.apiKey",)),
                "fallback": (2, (f"invalid-yaml:{path}",), ()),
            }),
        )
        for text, expected_by_mode in cases:
            self.reset_fixture()
            (self.root / path).write_text(text, encoding="utf-8")
            for mode in self.PARSER_MODES:
                code_expected, errors, findings = expected_by_mode[mode]
                with self.subTest(text=text, mode=mode):
                    with self.parser_context(mode):
                        if errors:
                            with self.assertRaises(drift.DriftError) as caught:
                                drift.check_repository(self.root)
                            self.assertEqual(str(caught.exception), errors[0])
                        else:
                            self.assertEqual(drift.check_repository(self.root), list(findings))
                        self.assert_cli(code_expected, errors=errors, findings=findings)
                        code, output = self.run_cli("--json")
                        self.assertEqual(code, code_expected)
                        self.assertNotIn(PLAIN_VALUE, output)


COMPARE_BASE_FILES = {
    ".github/dependabot.yml": (
        "version: 2\n"
        "updates:\n"
        '  - package-ecosystem: "npm"\n'
        '    directory: "/apps/alpha"\n'
        "    schedule:\n"
        '      interval: "weekly"\n'
        '  - package-ecosystem: "npm"\n'
        '    directory: "/apps/beta"\n'
        "    schedule:\n"
        '      interval: "weekly"\n'
        '  - package-ecosystem: "npm"\n'
        '    directory: "/apps/software-factory"\n'
        "    schedule:\n"
        '      interval: "weekly"\n'
        '  - package-ecosystem: "npm"\n'
        '    directory: "/apps/personal-agent"\n'
        "    schedule:\n"
        '      interval: "weekly"\n'
    ),
    ".github/CODEOWNERS": (
        "* @owner\n"
        "/apps/alpha/ @owner\n"
        "/apps/beta/ @owner\n"
        "/apps/software-factory/ @owner\n"
        "/apps/personal-agent/ @owner\n"
    ),
    ".github/workflows/ci.yml": "name: CI\non: push\n",
    ".harness/skills.json": '{"schema": 1}\n',
    "apps/alpha/factory.yaml": (
        "apiVersion: software-factory/v1\n"
        "kind: FactoryConfig\n"
        "runtime:\n"
        "  transportMode: aether-hub\n"
        "providers:\n"
        "  local-codex:\n"
        "    kind: aether-a2a\n"
    ),
    "apps/beta/keep.txt": "keep\n",
    "apps/software-factory/schemas/pa-v0.11.schema.json": '{"$id": "synthetic"}\n',
    "apps/software-factory/src/config/loader.ts": "export const loader = 1;\n",
    "apps/software-factory/src/optimization/router.ts": "export const router = 1;\n",
    "apps/software-factory/src/pa/protocol.ts": "export const protocol = 1;\n",
    "apps/software-factory/package.json": '{"name": "sf"}\n',
    "apps/personal-agent/package.json": '{"name": "pa"}\n',
    "notes.txt": "unrelated\n",
}


@unittest.skipUnless(shutil.which("git"), "git required")
class CompareModeTests(unittest.TestCase):
    def setUp(self):
        temp = local_scratch() if sys.platform == "win32" else tempfile.TemporaryDirectory()
        self.root = Path(self.enterContext(temp))
        self.enterContext(patch.dict(os.environ, {"GIT_CEILING_DIRECTORIES": str(self.root.parent)}))
        self.assertEqual(git(self.root, "init", "-q").returncode, 0)
        write_files(self.root, COMPARE_BASE_FILES)
        self.base = self.commit("base")

    def commit(self, message):
        self.assertEqual(git(self.root, "add", "-A").returncode, 0)
        result = git(
            self.root,
            "-c", "user.name=synthetic",
            "-c", "user.email=synthetic@example.invalid",
            "-c", "commit.gpgsign=false",
            "commit", "-q", "-m", message,
        )
        self.assertEqual(result.returncode, 0, result.stderr.decode("utf-8", errors="replace"))
        return git(self.root, "rev-parse", "HEAD").stdout.decode("utf-8").strip()

    def run_cli(self, *args):
        stream = io.StringIO()
        with redirect_stdout(stream):
            code = drift.main(["--root", str(self.root), *args])
        return code, stream.getvalue()

    def test_same_commit_passes_and_reports_hashes(self):
        code, output = self.run_cli("--base", self.base, "--head", self.base[:7])
        self.assertEqual(code, 0)
        self.assertIn("config drift compare: ok", output)
        self.assertIn(f"base={self.base}", output)
        self.assertIn(f"head={self.base}", output)
        self.assertIn("affected=0", output)
        code, payload_text = self.run_cli("--json", "--base", self.base, "--head", self.base)
        self.assertEqual(code, 0)
        payload = json.loads(payload_text)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["mode"], "compare")
        self.assertEqual(payload["conclusion"], "no-drift")
        self.assertEqual(payload["affected"], [])
        self.assertEqual(payload["errors"], [])
        by_path = {item["path"]: item for item in payload["files"]}
        expected = hashlib.sha256(
            COMPARE_BASE_FILES["apps/alpha/factory.yaml"].encode("utf-8")
        ).hexdigest()
        record = by_path["apps/alpha/factory.yaml"]
        self.assertEqual(record["category"], "factory-config")
        self.assertEqual(record["status"], "unchanged")
        self.assertEqual(record["before_sha256"], expected)
        self.assertEqual(record["after_sha256"], expected)
        self.assertEqual(by_path[".github/workflows/ci.yml"]["category"], "ci-workflow")
        self.assertEqual(
            by_path["apps/software-factory/schemas/pa-v0.11.schema.json"]["category"],
            "contract-schema",
        )
        self.assertNotIn("notes.txt", by_path)
        self.assertEqual(git(self.root, "status", "--porcelain").stdout, b"")

    def test_real_drift_detects_changed_added_removed(self):
        changed_path = "apps/alpha/factory.yaml"
        removed_path = ".github/workflows/ci.yml"
        added_path = "apps/software-factory/schemas/receipt.schema.json"
        changed_text = COMPARE_BASE_FILES[changed_path] + "  # drift\n"
        write_files(self.root, {
            changed_path: changed_text,
            added_path: '{"$id": "receipt"}\n',
            "notes.txt": "unrelated change\n",
        })
        (self.root / removed_path).unlink()
        head = self.commit("drift")
        before = hashlib.sha256(COMPARE_BASE_FILES[changed_path].encode("utf-8")).hexdigest()
        after = hashlib.sha256(changed_text.encode("utf-8")).hexdigest()
        code, output = self.run_cli("--base", self.base, "--head", head)
        self.assertEqual(code, 1)
        self.assertIn("config drift compare: drift", output)
        self.assertIn(f"- changed: {changed_path} (factory-config) sha256 {before} -> {after}", output)
        self.assertIn(f"- removed: {removed_path} (ci-workflow) sha256 ", output)
        self.assertIn(f"- added: {added_path} (contract-schema) sha256 none -> ", output)
        self.assertNotIn("notes.txt", output)
        self.assertNotIn("# drift", output)
        code, payload_text = self.run_cli("--json", "--base", self.base, "--head", head)
        self.assertEqual(code, 1)
        payload = json.loads(payload_text)
        self.assertFalse(payload["ok"])
        self.assertEqual(payload["conclusion"], "drift")
        self.assertEqual(payload["affected"], [removed_path, changed_path, added_path])
        by_path = {item["path"]: item for item in payload["files"]}
        self.assertEqual(by_path[changed_path]["status"], "changed")
        self.assertEqual(by_path[changed_path]["before_sha256"], before)
        self.assertEqual(by_path[changed_path]["after_sha256"], after)
        self.assertEqual(by_path[removed_path]["status"], "removed")
        self.assertIsNone(by_path[removed_path]["after_sha256"])
        self.assertEqual(by_path[added_path]["status"], "added")
        self.assertIsNone(by_path[added_path]["before_sha256"])
        unchanged = by_path["apps/software-factory/schemas/pa-v0.11.schema.json"]
        self.assertEqual(unchanged["status"], "unchanged")

    def test_default_mode_contract_unchanged(self):
        code, output = self.run_cli()
        self.assertEqual(code, 0)
        self.assertEqual(output.strip(), "config drift check: ok")
        code, payload_text = self.run_cli("--json")
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(payload_text), {"ok": True, "errors": [], "findings": []})

    def test_invalid_or_missing_sha_fails_closed(self):
        tree = git(self.root, "rev-parse", "HEAD^{tree}").stdout.decode("utf-8").strip()
        cases = (
            (("--base", self.base), "usage:base-head-pair"),
            (("--head", self.base), "usage:base-head-pair"),
            (("--base", "not-a-sha", "--head", self.base), "invalid-sha:base"),
            (("--base", self.base, "--head", "xyz"), "invalid-sha:head"),
            (("--base", "0" * 40, "--head", self.base), "unknown-commit:base"),
            (("--base", self.base, "--head", "f" * 40), "unknown-commit:head"),
            (("--base", tree, "--head", self.base), "unknown-commit:base"),
        )
        for args, expected in cases:
            with self.subTest(args=args):
                code, output = self.run_cli(*args)
                self.assertEqual(code, 2)
                self.assertIn(f"config drift check: error: {expected}", output)
                code, payload_text = self.run_cli("--json", *args)
                self.assertEqual(code, 2)
                self.assertEqual(
                    json.loads(payload_text),
                    {"ok": False, "errors": [expected], "findings": []},
                )

    def test_missing_root_and_non_git_fail_closed(self):
        stream = io.StringIO()
        with redirect_stdout(stream):
            code = drift.main([
                "--root", str(self.root / "absent"), "--base", self.base, "--head", self.base,
            ])
        self.assertEqual(code, 2)
        self.assertIn("invalid-root", stream.getvalue())
        temp = local_scratch() if sys.platform == "win32" else tempfile.TemporaryDirectory()
        non_git = Path(self.enterContext(temp))
        write_files(non_git, {"notes.txt": "x\n"})
        stream = io.StringIO()
        with redirect_stdout(stream):
            code = drift.main([
                "--root", str(non_git), "--base", self.base, "--head", self.base,
            ])
        self.assertEqual(code, 2)
        self.assertIn("not-a-git-repository", stream.getvalue())
        self.assertEqual(git(non_git, "rev-parse", "--show-toplevel").returncode, 128)

    def test_empty_inventory_fails_closed(self):
        temp = local_scratch() if sys.platform == "win32" else tempfile.TemporaryDirectory()
        root = Path(self.enterContext(temp))
        self.enterContext(patch.dict(os.environ, {"GIT_CEILING_DIRECTORIES": str(root.parent)}))
        self.assertEqual(git(root, "init", "-q").returncode, 0)
        write_files(root, {"notes.txt": "only unrelated\n"})
        self.assertEqual(git(root, "add", "-A").returncode, 0)
        result = git(
            root,
            "-c", "user.name=synthetic",
            "-c", "user.email=synthetic@example.invalid",
            "-c", "commit.gpgsign=false",
            "commit", "-q", "-m", "only",
        )
        self.assertEqual(result.returncode, 0, result.stderr.decode("utf-8", errors="replace"))
        sha = git(root, "rev-parse", "HEAD").stdout.decode("utf-8").strip()
        stream = io.StringIO()
        with redirect_stdout(stream):
            code = drift.main(["--root", str(root), "--base", sha, "--head", sha])
        self.assertEqual(code, 2)
        self.assertIn("inventory-empty", stream.getvalue())

    def test_oversize_inventory_blob_fails_closed(self):
        with patch.object(drift, "MAX_COMPARE_BYTES", 4):
            code, output = self.run_cli("--json", "--base", self.base, "--head", self.base)
        self.assertEqual(code, 2)
        payload = json.loads(output)
        self.assertFalse(payload["ok"])
        self.assertEqual(len(payload["errors"]), 1)
        self.assertTrue(payload["errors"][0].startswith("oversize:"))

    def test_alias_script_delegates_to_canonical_gate(self):
        script = Path(__file__).resolve().parents[1] / "scripts" / "verify_config_drift.py"
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        for args, expected in (
            (("--base", self.base, "--head", self.base), "config drift compare: ok"),
            ((), "config drift check: ok"),
        ):
            with self.subTest(args=args):
                result = subprocess.run(
                    [sys.executable, "-I", "-B", str(script), "--root", str(self.root), *args],
                    capture_output=True,
                    timeout=120,
                    creationflags=flags,
                )
                self.assertEqual(result.returncode, 0, result.stderr.decode("utf-8", errors="replace"))
                self.assertIn(expected, result.stdout.decode("utf-8"))


@unittest.skipUnless(shutil.which("git"), "git required")
class TrackedFileTests(unittest.TestCase):
    def test_only_tracked_files_are_scanned(self):
        temp = local_scratch() if sys.platform == "win32" else tempfile.TemporaryDirectory()
        root = Path(self.enterContext(temp))
        build_fixture(root)
        (root / "apps" / "beta" / "tracked.yaml").write_text(
            f'provider:\n  apiKey: "{PLAIN_VALUE}"\n', encoding="utf-8")
        self.assertEqual(git(root, "init", "-q").returncode, 0)
        self.assertEqual(git(root, "add", "-A").returncode, 0)
        (root / "apps" / "beta" / "untracked.yaml").write_text(
            f'provider:\n  apiKey: "{PLAIN_VALUE}"\n', encoding="utf-8")
        self.assertEqual(
            drift.check_repository(root),
            ["plaintext-apiKey:apps/beta/tracked.yaml:provider.apiKey"],
        )


if __name__ == "__main__":
    unittest.main()
