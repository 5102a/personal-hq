"""Config drift self-check tests on synthetic repositories. No network, no repository writes."""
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
