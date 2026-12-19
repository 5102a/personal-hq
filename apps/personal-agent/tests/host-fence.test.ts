import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Store } from "../src/store.ts";
import { runSf } from "../src/sf.ts";
import { createPaClient } from "../../software-factory/dist/src/pa/client.js";

const scope = { factoryId: "factory", projectId: "project", callerId: "hq" };
const submit = { op: "submit", id: "a", intent: {
  goal: "Compute", constraints: ["No side effects"], deliveryTarget: { level: "local" },
  acceptance: [{ criterionId: "ready", text: "Valid output" }],
} };
const secret = () => randomBytes(32).toString("hex");

for (const point of ["before-submit", "before-client-retry"]) {
  test("old host cannot send after a transfer " + point, async t => {
    const home = mkdtempSync(join(tmpdir(), "pa-host-fence-"));
    const admin = new Store(home);
    admin.record({ op: "goal", id: "g", title: "Report", acceptance: "Verified" });
    admin.record({ op: "task", id: "a", goalId: "g", title: "Compute" });
    const token = secret();
    admin.transfer("a", 0, "codex", token, 60000);
    const store = new Store(home, { id: "a", epoch: 1, token });
    t.after(() => { store.close(); admin.close(); rmSync(home, { recursive: true, maxRetries: 3 }); });
    let writes = 0, calls = 0;
    const request = createPaClient({ url: "http://127.0.0.1:1", scope, token: secret(),
      fetch: async (_, init) => {
        calls++;
        const req = JSON.parse(String(init?.body));
        const reply = (status: number, data: object) => Response.json({ ...req,
          kind: status === 200 ? "PAResult" : "PAError", body: { op: req.body.op, ...data } }, { status });
        if (req.body.op === "capabilities") return reply(200, { operations: ["get","events","submit","exceptions"] });
        if (req.body.op === "get") {
          if (point === "before-submit" || writes === 1) admin.transfer("a", 1, "claude", secret(), 60000);
          return reply(404, { code: "not_found" });
        }
        writes++;
        throw new DOMException("lost", "TimeoutError");
      },
    }).request;
    await assert.rejects(runSf(store, submit, scope, request));
    assert.equal(writes, point === "before-submit" ? 0 : 1);
    const before = calls;
    await assert.rejects(runSf(store, { op: "sync", id: "a" }, scope, request));
    assert.equal(calls, before);
  });
}
