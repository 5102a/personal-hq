import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest

api = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts" / "resume.pyw"))


class Resume(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.context = {"eventId": "evt", "next": 1}
        (self.root / "context").write_text(json.dumps(self.context))

    def call(self, name, **args):
        return api["claim"](self.root, name, args)

    def test_order_and_replay(self):
        with self.assertRaises(ValueError):
            self.call("advance")
        data = self.call("read_context")
        self.assertEqual(data["context"], self.context)
        with self.assertRaises(FileExistsError):
            self.call("read_context")
        for challenge, index in [("wrong", 1), (data["challenge"], 0), (data["challenge"], True)]:
            with self.assertRaises(ValueError):
                self.call("advance", challenge=challenge, next=index)
        result = self.call("advance", challenge=data["challenge"], next=1)
        self.assertEqual(result["nonce"], (self.root / "nonce").read_text())
        with self.assertRaises(FileExistsError):
            self.call("advance", challenge=data["challenge"], next=1)

    @unittest.skipUnless(sys.platform == "win32", "Windows MCP transport")
    def test_stdio(self):
        script = Path(__file__).resolve().parents[1] / "scripts" / "resume.pyw"
        cmd = [str(Path(sys.executable).with_name("pythonw.exe")), "-I", "-B", str(script),
               "--serve", str(self.root)]

        def request(name, args):
            msg = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                   "params": {"name": name, "arguments": args}}
            result = subprocess.run(cmd, input=(json.dumps(msg) + "\n").encode(),
                                    capture_output=True, timeout=5, creationflags=subprocess.CREATE_NO_WINDOW,
                                    check=True)
            return json.loads(result.stdout)["result"]

        data = json.loads(request("read_context", {})["content"][0]["text"])
        args = {"challenge": data["challenge"], "next": data["context"]["next"]}
        body = json.loads(request("advance", args)["content"][0]["text"])
        self.assertRegex(body["nonce"], r"^[a-f0-9]{32}$")
        self.assertTrue(request("advance", args)["isError"])


if __name__ == "__main__":
    unittest.main(testRunner=unittest.TextTestRunner(stream=sys.stdout, verbosity=2))
