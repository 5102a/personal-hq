"""Offline checks. Fixtures are synthetic and never loaded from a working copy."""
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))
import verify_offline as offline

sys.path.insert(0, str(Path(__file__).resolve().parent))
from local_scratch import local_scratch


class SkillManifestTests(unittest.TestCase):
    def test_repository_manifest(self):
        offline.check_skills(SCRIPTS.parent)

    def fixture(self):
        temp = local_scratch() if sys.platform == "win32" else tempfile.TemporaryDirectory()
        root = Path(self.enterContext(temp))
        (root / ".harness").mkdir()
        (root / "scripts").mkdir()
        (root / "AGENTS.md").write_text("[skills](.harness/skills.json)", encoding="utf-8")
        (root / "scripts/verify_offline.py").write_text("# fixture", encoding="utf-8")
        manifest = root / ".harness/skills.json"
        shutil.copyfile(SCRIPTS.parent / ".harness/skills.json", manifest)
        offline.check_skills(root)
        return root

    def test_invalid_manifests(self):
        root = self.fixture()
        manifest = root / ".harness/skills.json"
        baseline = manifest.read_bytes()
        original = json.loads(baseline)
        pins = original["skills"]
        bad = [
            [], {}, dict(original, schema=True), dict(original, schema=1.0),
            dict(original, schema=2), dict(original, skills=[]),
            dict(original, guide="../AGENTS.md"), dict(original, check="/outside"),
            dict(original, check="AGENTS.md"),
            dict(original, skills=dict(pins, extra="a" * 64)),
        ]
        for name in pins:
            bad.append(dict(original, skills={k: v for k, v in pins.items() if k != name}))
        for value in ("a" * 63, "a" * 65, "A" * 64, "x" * 64, None):
            bad.append(dict(original, skills={**pins, "skill-evaluator": value}))

        for index, sample in enumerate(bad):
            with self.subTest(case=index):
                manifest.write_text(json.dumps(sample), encoding="utf-8")
                with self.assertRaises(ValueError):
                    offline.check_skills(root)
        for content in (b"{", b'{"schema":0,' + baseline.lstrip()[1:]):
            manifest.write_bytes(content)
            with self.assertRaises(ValueError):
                offline.check_skills(root)

    def test_missing_or_broken_references(self):
        for name in (".harness/skills.json", "AGENTS.md", "scripts/verify_offline.py"):
            with self.subTest(missing=name):
                root = self.fixture()
                (root / name).unlink()
                with self.assertRaises(FileNotFoundError):
                    offline.check_skills(root)
        root = self.fixture()
        (root / "AGENTS.md").write_text("[skills](wrong.json)", encoding="utf-8")
        with self.assertRaises(ValueError):
            offline.check_skills(root)


class ReceiptTests(unittest.TestCase):
    def setUp(self):
        self.task = {"task_id": "T1", "status": "new"}
        self.receipt = {
            "task_id": "T1", "kind": "nas-archive", "mode": "execute",
            "ok": True, "sqlite_backup": "ok", "robocopy_exit_code": 1,
        }

    def test_duplicate_and_timeout_reconcile_before_retry(self):
        for status in ("new", "timeout", "completed"):
            task = dict(self.task, status=status)
            self.assertEqual(offline.decide(task, self.receipt, True), "duplicate")
        timeout = dict(self.task, status="timeout")
        self.assertEqual(offline.decide(timeout, None, True), "hold")
        self.assertEqual(offline.decide(timeout, dict(self.receipt, ok=False), True), "hold")
        self.assertEqual(offline.decide(dict(self.task, status="completed"), None, True), "hold")

    def test_incomplete_or_conflicting_evidence_never_allows_copy(self):
        for field in self.task:
            task = self.task.copy()
            del task[field]
            self.assertEqual(offline.decide(task, None, True), "invalid")
        for field in self.receipt:
            receipt = self.receipt.copy()
            del receipt[field]
            self.assertEqual(offline.decide(self.task, receipt, True), "invalid")
        for patch in ({"task_id": "T2"}, {"kind": "other"}, {"mode": "dry-run"},
                      {"ok": 1}, {"robocopy_exit_code": True}, {"robocopy_exit_code": 8},
                      {"sqlite_backup": "failed"}):
            self.assertEqual(offline.decide(self.task, dict(self.receipt, **patch), True), "invalid")
        for status in ("unknown", "active", "unexpected"):
            self.assertEqual(offline.decide(dict(self.task, status=status), None, True), "hold")

    def test_only_explicit_permission_allows_new_simulation(self):
        for value in (False, None, "yes", 1):
            self.assertEqual(offline.decide(self.task, None, value), "denied")
        self.assertEqual(offline.decide(self.task, None, True), "simulate")

    def test_examples_count_actual_simulations(self):
        for case, decision, count in [
            ("normal", "simulate", 1), ("retry", "duplicate", 1),
            ("corrupt", "invalid", 1), ("denied", "denied", 0),
            ("timeout", "hold", 0), ("unknown", "hold", 0), ("missing", "invalid", 0),
        ]:
            self.assertEqual(offline.example(case), {"decision": decision, "simulations": count})


@unittest.skipUnless(sys.platform == "win32", "Windows archive tools required")
class ArchiveTests(unittest.TestCase):
    def setUp(self):
        temp = local_scratch()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / "sample #1"
        self.root.mkdir()
        self.source = self.root / "source"
        self.target = self.root / "target"
        self.ledger = self.root / "receipt.jsonl"
        self.source.mkdir()
        self.db = self.source / "acp.sqlite"
        self.media = b"sample" * 1024
        (self.source / "clip.bin").write_bytes(self.media)
        (self.source / "unfinished.part").write_bytes(b"partial")
        (self.source / "releases").mkdir()
        (self.source / "releases" / "skip").touch()

        # Remove deployment defaults and replace only the remote preflight.
        # Never run the deployed entry point or resolve a share.
        original = (SCRIPTS / "archive-acp-to-nas.ps1").read_text(encoding="utf-8-sig")
        start = original.index("$ErrorActionPreference =")
        probe = original.index("$uncParts =", start)
        resume = original.index("$result.target_exists =", probe)
        self.script = self.root / "local.ps1"
        self.script.write_text(
            "param([switch]$Execute)\n"
            "$SourceRoot = Join-Path $PSScriptRoot 'source'\n"
            "$TargetRoot = Join-Path $PSScriptRoot 'target'\n"
            "$LogDir = Join-Path $PSScriptRoot 'logs'\n"
            "$LedgerPath = Join-Path $PSScriptRoot 'receipt.jsonl'\n"
            + original[start:probe] + original[resume:], encoding="utf-8-sig")

    def archive(self, execute=False, expected=0):
        system = Path(os.environ["SystemRoot"]) / "System32"
        cmd = [system / "WindowsPowerShell/v1.0/powershell.exe", "-NoProfile",
               "-NonInteractive", "-WindowStyle", "Hidden", "-File", self.script]
        if execute:
            cmd.append("-Execute")
        env = {
            "SystemRoot": str(system.parent),
            "PATH": os.pathsep.join([str(system), str(Path(sys.executable).parent)]),
            "PATHEXT": ".COM;.EXE;.BAT;.CMD", "ComSpec": str(system / "cmd.exe"),
            "TEMP": str(self.root), "TMP": str(self.root),
        }
        proc = subprocess.run(cmd, cwd=self.root, capture_output=True, timeout=45, env=env,
                              creationflags=subprocess.CREATE_NO_WINDOW)
        self.assertEqual(proc.returncode, expected)
        try:
            result = json.loads(proc.stdout.decode("ascii", errors="replace"))
        except ValueError:
            self.fail("invalid archive summary")
        self.assertEqual(result["ok"], expected == 0)
        self.assertEqual(result["ledger_written"], execute and expected == 0)
        return result

    def test_dry_run(self):
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("create table samples(n)")
        result = self.archive()
        self.assertTrue(result["sqlite_readable"])
        self.assertEqual(result["sqlite_tables"], 1)
        self.assertEqual(result["mode"], "dry-run")
        self.assertEqual(sorted(p.name for p in self.root.parent.iterdir()), ["sample #1"])
        self.assertFalse(self.target.exists())
        self.assertFalse(self.ledger.exists())

    def test_failed_receipt_is_not_success(self):
        self.ledger.mkdir()
        self.archive(execute=True, expected=2)

    def test_restore_and_repeat(self):
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("pragma journal_mode=wal")
            db.execute("create table samples(n)")
            db.execute("insert into samples values(17)")
            db.commit()
            db.execute("insert into samples values(99)")
            self.archive(execute=True)
            again = self.archive(execute=True)
            self.assertEqual(again["robocopy"]["files_copied"], 0)
        self.assertEqual(sorted(p.name for p in self.target.iterdir()), ["acp.sqlite", "clip.bin"])
        restored = shutil.copytree(self.target, self.root / "restore")
        with closing(sqlite3.connect((restored / "acp.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
            self.assertEqual(db.execute("pragma integrity_check").fetchall(), [("ok",)])
            self.assertEqual(db.execute("select * from samples").fetchall(), [(17,)])
        digest = hashlib.sha256((restored / "clip.bin").read_bytes()).digest()
        self.assertEqual(digest, hashlib.sha256(self.media).digest())
        rows = self.ledger.read_text(encoding="utf-8-sig").splitlines()
        self.assertEqual(len(rows), 2)
        snapshot_size = (self.target / "acp.sqlite").stat().st_size
        for row, media_size in zip(rows, (len(self.media), 0)):
            receipt = dict(json.loads(row), task_id="T1")
            self.assertEqual(receipt["bytes_copied"], snapshot_size + media_size)
            self.assertEqual(offline.decide({"task_id": "T1", "status": "timeout"},
                                            receipt, True), "duplicate")

    def test_damage_keeps_previous_snapshot_and_receipt(self):
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("create table samples(n)")
        self.archive(execute=True)
        snapshot = self.target / "acp.sqlite"
        before = snapshot.read_bytes(), self.ledger.read_bytes()
        for bad in (b"broken", b""):
            self.db.write_bytes(bad)
            self.archive(execute=True, expected=2)
            self.assertEqual(before, (snapshot.read_bytes(), self.ledger.read_bytes()))

    def test_interrupted_replace_then_retry(self):
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("create table samples(n)")
            self.archive(execute=True)
            snapshot = self.target / "acp.sqlite"
            previous = snapshot.read_bytes(), self.ledger.read_bytes()
            db.execute("insert into samples values(42)")
            db.commit()
            # Windows prevents replace while a reader holds the previous file.
            with snapshot.open("rb"):
                self.archive(execute=True, expected=2)
            self.assertEqual(previous, (snapshot.read_bytes(), self.ledger.read_bytes()))
            self.assertFalse(any(self.target.glob("*.tmp")))
            self.archive(execute=True)
        with closing(sqlite3.connect(snapshot)) as restored:
            self.assertEqual(restored.execute("select * from samples").fetchall(), [(42,)])

    def test_corrupt_dry_run_does_not_report_success(self):
        self.db.write_bytes(b"broken")
        result = self.archive(expected=2)
        self.assertFalse(result["sqlite_readable"])
        self.assertFalse(self.target.exists())
        self.assertFalse(self.ledger.exists())

    def test_rollback_journal_is_not_a_media_file(self):
        (self.source / "acp.sqlite-journal").write_bytes(b"stale")
        self.archive(execute=True)
        self.assertFalse((self.target / "acp.sqlite-journal").exists())


if __name__ == "__main__":
    unittest.main()
