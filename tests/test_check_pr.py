"""Local PR checks on disposable repositories. No remotes or real hooks."""
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import check_pr as checks

sys.path.insert(0, str(Path(__file__).resolve().parent))
from local_scratch import local_scratch


class NamingTests(unittest.TestCase):
    def test_branch(self):
        for name in ("fix/receipt-write", "docs/branch-naming", "chore/branch-checks",
                     "test/db2", "feat/v2-retry"):
            checks.check_branch(name)
        for name in ("", "main", "fix", "/fix", "fix/", "fix/123", "fix/12-34",
                     "fix/a b", "fix/中文", "fix/a_b", "fix/A", "Fix/a", "fix//a",
                     "fix/a/b", "fix/-a", "fix/a-", "fix/a--b", "fix／a", "fix/a\n",
                     "codex/task", "author/fix/a", "origin/fix/a", "refs/heads/fix/a"):
            with self.subTest(name=name), self.assertRaises(checks.Rejected):
                checks.check_branch(name)

    def test_title(self):
        for title in ("docs: 更新文档", "fix(archive)!: reject empty output",
                      "feat!: 改入口", "test(db): cover retry", "fix: #42"):
            checks.check_title(title)
        for title in ("", "Fix: ok", "fix(): x", "fix( ): x", "fix: ", "feat:    ",
                      "fix:x", "fix: \t", "feat!!: x", "other: x", "Merge text"):
            with self.subTest(title=title), self.assertRaises(checks.Rejected):
                checks.check_title(title)

    def test_python_syntax_and_names(self):
        checks.check_python(b"def save_item(task_id):\n    count = 1\n")
        for bad in (b"def broken(", b"def BadName(): pass", b"badName = 1"):
            with self.assertRaises(checks.Rejected):
                checks.check_python(bad)

    @unittest.skipUnless(sys.platform == "win32", "Windows PowerShell required")
    def test_parse_powershell_without_execution(self):
        root = Path(__file__).resolve().parent
        checks.check_powershell(root, b"function Get-ItemCount { exit 1 }\nexit 2")
        for bad in (b"function BadName {}", b"function Get-Count {"):
            with self.assertRaises(checks.Rejected):
                checks.check_powershell(root, bad)

    def test_relative_scratch_fails_before_creation(self):
        with patch.dict(os.environ, TEMP="relative"), patch("tempfile.TemporaryDirectory") as create:
            with self.assertRaises(ValueError):
                local_scratch()
            create.assert_not_called()


@unittest.skipUnless(sys.platform == "win32", "fixed Windows scratch required")
class HistoryTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1"))
        temp = local_scratch()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.git("init", "--initial-branch=main", "--template=")
        self.git("config", "user.name", "Fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        self.commit("historical title")
        self.git("update-ref", "refs/remotes/origin/main", "HEAD")
        checks.create_branch(self.root, "test/fixture")

    def git(self, *args):
        return checks.git(self.root, *args)

    def commit(self, title):
        self.git("commit", "--allow-empty", "-m", title)

    def test_invalid_creation_does_not_switch(self):
        with self.assertRaises(checks.Rejected):
            checks.create_branch(self.root, "fix/bad/name")
        self.assertEqual(self.git("symbolic-ref", "HEAD"), "refs/heads/test/fixture")

    def test_bad_middle_commit_and_fix(self):
        self.commit("docs: first")
        self.commit("Merge fake")
        self.commit("test: last")
        with self.assertRaisesRegex(checks.Rejected, "title"):
            checks.inspect_pr(self.root)
        # New valid work from the same base, leaving the rejected history intact.
        checks.create_branch(self.root, "fix/valid")
        self.commit("fix(scope)!: corrected")
        self.assertEqual(checks.inspect_pr(self.root), 1)

    def test_real_merge_checks_both_parents(self):
        self.commit("docs: first")
        self.git("switch", "-c", "feat/side")
        self.commit("feat: side")
        self.git("switch", "test/fixture")
        self.git("merge", "--no-ff", "-m", "automatic merge", "feat/side")
        self.assertEqual(checks.inspect_pr(self.root), 2)
        self.git("switch", "-c", "fix/bad")
        self.commit("bad side title")
        self.git("switch", "test/fixture")
        self.git("merge", "--no-ff", "-m", "another merge", "fix/bad")
        with self.assertRaisesRegex(checks.Rejected, "title"):
            checks.inspect_pr(self.root)

    def test_raw_title_and_branch(self):
        self.commit("fix:\nsummary on next line")
        with self.assertRaisesRegex(checks.Rejected, "title"):
            checks.inspect_pr(self.root)
        self.git("switch", "-c", "fix/topic\u00a0")
        with self.assertRaisesRegex(checks.Rejected, "branch"):
            checks.inspect_pr(self.root)

    def test_missing_base(self):
        self.commit("docs: valid")
        self.git("update-ref", "-d", "refs/remotes/origin/main")
        with self.assertRaises(checks.Rejected):
            checks.inspect_pr(self.root)

    def test_invalid_branch_and_detached_head(self):
        self.git("switch", "-c", "fix/a/b")
        self.commit("fix: valid")
        with self.assertRaisesRegex(checks.Rejected, "branch"):
            checks.inspect_pr(self.root)
        self.git("switch", "--detach")
        with self.assertRaises(checks.Rejected):
            checks.inspect_pr(self.root)

    def test_invalid_python(self):
        (self.root / "scripts").mkdir()
        code = self.root / "scripts" / "demo.py"
        code.write_bytes(b"def badName(): pass\n")
        self.git("add", "scripts/demo.py")
        self.commit("feat: new helper")
        with self.assertRaisesRegex(checks.Rejected, "python"):
            checks.inspect_pr(self.root)


if __name__ == "__main__":
    unittest.main()
