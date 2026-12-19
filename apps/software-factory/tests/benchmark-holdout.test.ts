import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

// Fixed partial repairs test the extra signal of the holdout, independently of any model.
const partial: Record<string, (s: string) => string> = {
  "retry-receipt": s => s.replace("    credits.push", `    if (credits.some(r => r.op === op)) return false;
    credits.push`),
  "offline-peer": s => s.replace("    const result = run(id);", `    if (localResults.get(id)) return;
    const result = run(id);`),
  "lost-ack": s => s.replace("  const row = store.append(id, units);",
    "  const row = store.entries().find(r => r.id === id) ?? store.append(id, units);"),
};

for (const [id, mutate] of Object.entries(partial)) {
  test(`holdout rejects a smoke-passing partial repair of ${id}`, async t => {
    const moduleUrl = new URL("../../benchmarks/cases/reliability.mjs", import.meta.url);
    const { cases } = await import(moduleUrl.href);
    const item = cases.find((c: { id: string }) => c.id === id);
    const [file, source] = Object.entries<string>(item.files)[0]!;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-control-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, "src"));
    const run = (name: string) => {
      const script = path.join(root, name + ".mjs");
      fs.writeFileSync(script, item[name]);
      const result = spawnSync(process.execPath, [script, root], {
        cwd: root, windowsHide: true, timeout: 10000, encoding: "utf8",
      });
      if (result.status !== 0) assert.match(result.stderr, /ERR_ASSERTION/);
      return result.status;
    };
    fs.writeFileSync(path.join(root, file), source);
    assert.equal(run("smoke"), 1);
    fs.writeFileSync(path.join(root, file), mutate(source));
    assert.equal(run("smoke"), 0);
    assert.equal(run("holdout"), 1);
  });
}
