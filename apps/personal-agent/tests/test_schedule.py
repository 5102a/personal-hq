import hashlib
import os
import json
import runpy
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from xml.etree import ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]


class ScheduleTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="pa & test ")
        self.addCleanup(temp.cleanup)
        self.config = Path(temp.name) / "watch.json"
        self.node = self.config.with_name("node.exe")
        self.node.touch()
        self.data = dict(node=str(self.node), intervalMinutes=5,
                         until=int(time.time()*1000)+3600000, secret="private-value")
        self.xml = None
        self.calls = []
        self.main = runpy.run_path(str(ROOT / "scripts/schedule.pyw"))["execute"]
        mock = patch("subprocess.run", side_effect=self.fake)
        mock.start()
        self.addCleanup(mock.stop)

    def fake(self, args, **kw):
        self.child = kw["env"]
        self.calls.append(args)
        self.assertGreater(kw["timeout"], 0)
        self.assertEqual(kw["stdin"], subprocess.DEVNULL)
        self.assertEqual(kw["creationflags"], 0x08000000)
        self.assertNotIn("private-value", repr(args))
        if args[0] == str(self.node):
            self.assertEqual(kw["cwd"], self.config.parent.resolve())
            self.assertEqual(kw["timeout"], 150)
            return subprocess.CompletedProcess(args, 0, b'{"secret":"private-value"}')
        if Path(args[0]).name == "whoami.exe":
            return subprocess.CompletedProcess(args, 0, b'"fake","S-1-5-21-123"')
        self.assertEqual(Path(args[0]).name, "schtasks.exe")
        if args[1] == "/Query":
            if "/TN" not in args:
                return subprocess.CompletedProcess(args, 0, b'')
            return subprocess.CompletedProcess(args, int(self.xml is None), self.xml or b'')
        if args[1] == "/Create":
            self.assertNotIn("/F", args)
            self.assertIsNone(self.xml)
            self.xml = Path(args[args.index("/XML")+1]).read_bytes()
        else:
            self.assertEqual(args[1], "/Delete")
            self.xml = None
        return subprocess.CompletedProcess(args, 0, b'')

    def action(self, op):
        self.config.write_text(json.dumps(self.data), encoding="utf8")
        return self.main(op, self.config)

    def test_lifecycle(self):
        self.assertEqual(self.action("status")["status"], "absent")
        task = self.action("install")["task"]
        self.assertEqual(self.action("status"), dict(task=task, status="installed"))
        root = ET.fromstring(self.xml)
        for tag, value in dict(Interval="PT5M", LogonType="InteractiveToken",
                               RunLevel="LeastPrivilege", StartWhenAvailable="true",
                               MultipleInstancesPolicy="IgnoreNew").items():
            self.assertEqual(root.findtext(".//{*}"+tag), value)
        self.assertTrue(root.findtext(".//{*}EndBoundary"))
        self.assertTrue(root.findtext(".//{*}DeleteExpiredTaskAfter"))
        self.assertNotIn("private-value", ET.tostring(root, encoding="unicode"))
        self.assertEqual(self.action("remove")["status"], "removed")
        self.assertIsNone(self.xml)

    def test_foreign_action(self):
        self.action("install")
        self.xml = self.xml.decode("utf16").replace(" tick ", " other ").encode("utf16")
        for op in ("install", "remove", "status"):
            with self.assertRaises(ValueError):
                self.action(op)
        self.assertIsNotNone(self.xml)

    def test_event_uses_only_the_configured_task(self):
        self.data["id"] = "task-1"
        self.action("event")
        self.assertEqual(self.calls[-1][-2:], ["--event", "task-1"])

    def test_tick(self):
        self.action("tick")
        self.assertEqual(self.child["PA_WATCH_CONFIG_SHA256"], hashlib.sha256(self.config.read_bytes()).hexdigest())
        self.assertEqual(self.calls, [[str(self.node), str(ROOT/"src/watch.ts"), str(self.config.resolve())]])
        line = Path(str(self.config)+".runs.jsonl").read_text()
        self.assertNotIn("private-value", line)
        self.assertEqual(json.loads(line)["exit"], 0)

    def test_timeout_logged_without_output(self):
        with patch("subprocess.run", side_effect=subprocess.TimeoutExpired(
                ["node"], 150, output=b"private-value")):
            with self.assertRaises(subprocess.TimeoutExpired):
                self.action("tick")
        line = Path(str(self.config)+".runs.jsonl").read_text()
        self.assertNotIn("private-value", line)
        self.assertTrue(json.loads(line)["timeout"])
        self.assertIsNone(json.loads(line)["exit"])

    def test_invalid_interval(self):
        for interval in (True, 0, 1.5, 44641):
            self.data["intervalMinutes"] = interval
            with self.assertRaises(ValueError):
                self.action("install")
        self.assertFalse(self.calls)

    @unittest.skipUnless(os.name == "nt", "Windows DPAPI")
    def test_dpapi_scope(self):
        self.data["id"] = "test"
        lease = dict(PA_LEASE_TASK="test", PA_LEASE_EPOCH="2", PA_LEASE_TOKEN="x"*48)
        side = Path(str(self.config)+".dpapi")
        with patch.dict(os.environ, lease):
            self.assertEqual(self.action("bind")["status"], "bound")
            original = side.read_bytes()
            self.assertNotIn(b"x"*48, original)
            with self.assertRaises(FileExistsError):
                self.action("bind")
            self.action("status")
            self.assertNotIn("PA_LEASE_TOKEN", self.child)
        with patch.dict(os.environ, SF_PA_TOKEN="ambient", PA_LEASE_TASK="other"):
            self.action("tick")
            self.assertNotIn("SF_PA_TOKEN", self.child)
            for key, value in lease.items():
                self.assertEqual(self.child[key], value)
        self.calls.clear()
        self.data["intervalMinutes"] += 1
        for op in ("tick", "unbind"):
            with self.assertRaises(OSError):
                self.action(op)
        self.assertEqual(side.read_bytes(), original)
        self.data["intervalMinutes"] -= 1
        copied = self.config.with_name("copy.json")
        copied.write_text(json.dumps(self.data))
        Path(str(copied)+".dpapi").write_bytes(original)
        with self.assertRaises(OSError):
            self.main("tick", copied)
        self.assertFalse(self.calls)
        self.assertEqual(self.action("unbind")["status"], "unbound")
        self.assertFalse(side.exists())

    @unittest.skipUnless(os.name == "nt", "Windows DPAPI")
    def test_full_scope_and_corruption(self):
        self.data["id"] = "test"
        values = dict(PA_LEASE_TASK="test", PA_LEASE_EPOCH="1", PA_LEASE_TOKEN="z"*48,
                      SF_PA_TOKEN="synthetic", SF_PA_URL="http://localhost:1234",
                      SF_PA_CALLER="caller", SF_PA_FACTORY="factory", SF_PA_PROJECT="project")
        with patch.dict(os.environ, values):
            self.action("bind")
        self.action("tick")
        for key, value in values.items():
            self.assertEqual(self.child[key], value)
        self.calls.clear()
        side = Path(str(self.config)+".dpapi")
        side.write_bytes(b"invalid")
        with self.assertRaises(OSError):
            self.action("tick")
        with self.assertRaises(OSError):
            self.action("unbind")
        self.assertTrue(side.exists())
        self.assertFalse(self.calls)

    def test_reject_mismatched_and_partial_scope(self):
        self.data["id"] = "test"
        lease = dict(PA_LEASE_TASK="test", PA_LEASE_EPOCH="2", PA_LEASE_TOKEN="x"*48)
        for invalid in [dict(PA_LEASE_TASK="other"), dict(PA_LEASE_EPOCH="0"),
                        dict(SF_PA_TOKEN="incomplete"), dict(PA_LEASE_TOKEN="")]:
            with patch.dict(os.environ, lease | invalid, clear=True):
                with self.assertRaises(ValueError):
                    self.action("bind")
        self.assertFalse(Path(str(self.config)+".dpapi").exists())

    def sf_chain(self):
        self.data["id"] = "test"
        self.data["continuation"] = dict(goalId="goal", contextSha256="d"*64, steps=[
            dict(id="test", system="sf", planDigest="a"*64),
            dict(id="create", system="acp", planDigest="b"*64),
            dict(id="verify", system="aap", planDigest="c"*64)])
        return dict(SF_PA_TOKEN="s"*48, SF_PA_URL="http://localhost:1234",
                    SF_PA_CALLER="caller", SF_PA_FACTORY="factory", SF_PA_PROJECT="project")

    @unittest.skipUnless(os.name == "nt", "Windows DPAPI")
    def test_sf_continuation_binding(self):
        values = self.sf_chain()
        side = Path(str(self.config)+".dpapi")
        lease = dict(PA_LEASE_TASK="test", PA_LEASE_EPOCH="1", PA_LEASE_TOKEN="x"*48)
        with patch.dict(os.environ, values, clear=True):
            self.assertEqual(self.action("bind")["status"], "bound")
        sealed = side.read_bytes()
        self.assertNotIn(b"s"*48, sealed)
        with patch.dict(os.environ, lease | dict(SF_PA_TOKEN="ambient")):
            for op in ("tick", "event"):
                self.action(op)
                self.assertTrue(lease.keys().isdisjoint(self.child))
                for key, value in values.items():
                    self.assertEqual(self.child[key], value)
        self.assertNotIn("s"*48, repr(self.calls))
        self.assertNotIn("s"*48, Path(str(self.config)+".runs.jsonl").read_text())
        self.calls.clear()
        raw = self.config.read_bytes()
        copy = self.config.with_name("copy.json")
        copy.write_bytes(raw)
        Path(str(copy)+".dpapi").write_bytes(sealed)
        self.config.write_bytes(raw+b" ")
        for config in (copy, self.config):
            with self.assertRaises(OSError):
                self.main("tick", config)
        self.assertFalse(self.calls)
        self.assertEqual(self.action("unbind")["status"], "unbound")
        with patch.dict(os.environ, lease):
            self.action("tick")
            self.assertEqual(self.child["PA_LEASE_TASK"], "test")

    def test_sf_continuation_scope(self):
        values = self.sf_chain()
        lease = dict(PA_LEASE_TASK="test", PA_LEASE_EPOCH="1", PA_LEASE_TOKEN="x"*48)
        for invalid in [lease, lease | values, values | dict(PA_LEASE_TASK="test"),
                        values | dict(SF_PA_TOKEN="s"*31), values | dict(SF_PA_URL="https://example.org"),
                        values | dict(SF_PA_URL="http://localhost:65536"),
                        {k: v for k, v in values.items() if k != "SF_PA_FACTORY"}]:
            with patch.dict(os.environ, invalid, clear=True), self.assertRaises(ValueError):
                self.action("bind")
        first, second, third = self.data["continuation"]["steps"]
        for steps in [[], [first], [first, third, second], [first | dict(id="other"), second, third],
                      [first | dict(planDigest="A"*64), second, third], [second, third]]:
            self.data["continuation"]["steps"] = steps
            with patch.dict(os.environ, values, clear=True), self.assertRaises(ValueError):
                self.action("bind")
        del self.data["continuation"]
        with patch.dict(os.environ, values, clear=True), self.assertRaises(ValueError):
            self.action("bind")
        self.assertFalse(Path(str(self.config)+".dpapi").exists())

    def test_expiry(self):
        self.data["until"] = 1
        self.assertEqual(self.action("tick")["status"], "expired")
        with self.assertRaises(ValueError):
            self.action("install")
        self.assertFalse(self.calls)


if __name__ == "__main__":
    unittest.main()
