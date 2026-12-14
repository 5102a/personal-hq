import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createFactoryKernel } from "../src/kernel/index.js";
import { startFactoryServer } from "../src/server/index.js";

test("Web discovers only local, unregistered factories and requires explicit authenticated attachment", async t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-discovery-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const kernel = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
  kernel.factories.create({ id: "existing", preset: "minimal", setDefault: true });
  const folder = path.join(homeDir, "factories", "sample");
  fs.mkdirSync(path.join(folder, "projects"), { recursive: true });
  fs.copyFileSync(path.join(homeDir, "factories/existing/factory.yaml"), path.join(folder, "factory.yaml"));
  fs.writeFileSync(path.join(folder, "projects/legacy.json"), JSON.stringify({
    apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: "legacy", name: "Demo" },
    target: { repo: "unread-private-location" },
  }));
  fs.writeFileSync(path.join(folder, "projects/other.yaml"), "not a project");
  fs.mkdirSync(path.join(homeDir, "factories/broken"));
  fs.writeFileSync(path.join(homeDir, "factories/broken/factory.yaml"), "bad: [");
  if (process.platform !== "win32") fs.symlinkSync(folder, path.join(homeDir, "factories/alias"));
  const server = await startFactoryServer({ kernel, port: 0, host: "127.0.0.1" });
  t.after(() => server.close());
  const url = server.url + "/api/v1/factories";
  const auth = { Authorization: "Bearer " + server.token };
  const before = fs.readFileSync(kernel.registry.registryPath, "utf8");
  const discover = async () => (await fetch(url + "?discover=1", { headers: auth })).json() as Promise<{ candidates: unknown[] }>;
  assert.equal((await fetch(url + "?discover=1")).status, 401);
  const result = await discover();
  assert.deepEqual(result.candidates, [{ id: "sample", projects: ["legacy"] }]);
  assert.equal(fs.readFileSync(kernel.registry.registryPath, "utf8"), before);
  const attach = (id: string, authorized = true) => fetch(url + "/attach", {
    method: "POST", headers: { ...(authorized ? auth : {}), "Content-Type": "application/json" },
    body: JSON.stringify({ id, configPath: "ignore", setDefault: true }),
  });
  assert.equal((await attach("sample", false)).status, 401);
  assert.ok(!(await attach("../outside")).ok);
  assert.equal((await attach("sample")).status, 201);
  assert.deepEqual((await discover()).candidates, []);
  assert.ok(!(await attach("sample")).ok);
  assert.equal(kernel.factories.getDefaultId(), "existing");
  assert.equal(kernel.factories.get("sample").storageMode, "managed");
  assert.equal(kernel.factories.list().length, 2);
  assert.deepEqual(kernel.projects.list("sample").filter(p => p.valid).map(p => p.id), ["legacy"]);
});

test("missing registry never overwrites a pre-existing local factory or reads a linked project", t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-existing-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const first = createFactoryKernel({ homeDir, autoSeedDefaultFactory: false });
  first.factories.create({ id: "software-dev", preset: "minimal" });
  const folder = path.join(homeDir, "factories", "software-dev");
  const file = path.join(folder, "factory.yaml");
  const original = fs.readFileSync(file, "utf8") + "\n# preserve\n";
  fs.writeFileSync(file, original);
  const project = path.join(folder, "projects", "legacy.json");
  fs.writeFileSync(project, JSON.stringify({
    apiVersion: "software-factory/v1", kind: "ProjectConfig", metadata: { id: "legacy", name: "Local" },
    target: { repo: "demo" },
  }));
  fs.unlinkSync(first.registry.registryPath);
  const next = createFactoryKernel({ homeDir });
  assert.deepEqual(next.registry.discover(), [{ id: "software-dev", projects: ["legacy"] }]);
  assert.equal(next.factories.list().length, 0);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  if (process.platform !== "win32") {
    const moved = path.join(homeDir, "outside.json");
    fs.renameSync(project, moved);
    fs.symlinkSync(moved, project);
    assert.deepEqual(next.registry.discover(), []);
  }
});
