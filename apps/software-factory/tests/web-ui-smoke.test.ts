import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createFactoryKernel } from "../src/kernel/kernel.js";
import { startFactoryServer, type RunningFactoryServer } from "../src/server/index.js";

/**
 * Offline desktop/Web UI smoke checklist (P1-3), Web half.
 * Boots the real HTTP server on loopback against a temporary home and walks the
 * same surface the browser control panel uses. Desktop-native items stay
 * unverified here and are listed in docs/MATURITY-v0.9.md.
 */

interface Fixture {
  root: string;
  home: string;
  server: RunningFactoryServer;
  close: () => Promise<void>;
}

async function boot(): Promise<Fixture> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-web-smoke-"));
  const home = path.join(root, "home");
  const kernel = createFactoryKernel({ homeDir: home, autoSeedDefaultFactory: false });
  kernel.factories.create({ id: "smoke", name: "Smoke Factory", preset: "minimal", transportMode: "local-only" });
  const server = await startFactoryServer({ kernel, port: 0, writeDescriptor: false });
  return {
    root,
    home,
    server,
    close: async () => {
      await server.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function snapshotTree(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).sort().map(rel => {
    const full = path.join(dir, rel);
    const stat = fs.statSync(full);
    return [rel, stat.isFile() ? stat.size : "dir", stat.mtimeMs].join("|");
  });
}

describe("Web control panel smoke checklist", () => {
  it("serves the panel shell with a same-origin token and only its own assets", async t => {
    const f = await boot();
    t.after(f.close);

    const shell = await fetch(f.server.url + "/");
    assert.equal(shell.status, 200);
    assert.equal(shell.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(shell.headers.get("cache-control"), "no-store");
    const html = await shell.text();
    assert.match(html, /<title>Software Factory Control Panel<\/title>/);
    assert.match(html, /src="\/app\.js"/);
    assert.ok(html.includes(`<meta name="sf-daemon-token" content="${f.server.token}">`));
    assert.match(html, /id="factory-list"/);

    const js = "application/javascript; charset=utf-8";
    const css = "text/css; charset=utf-8";
    const assets: Array<[string, string]> = [
      ["/app.js", js],
      ["/compositions.js", js],
      ["/delivery.js", js],
      ["/global.js", js],
      ["/labels.js", js],
      ["/session-status.js", js],
      ["/trace-graph.js", js],
      ["/trace-project.js", js],
      ["/trace-stream.js", js],
      ["/trace.js", js],
      ["/styles.css", css],
      ["/trace.css", css],
      ["/trace-graph.css", css],
      ["/global.css", css],
    ];
    // Every file shipped in web/ is walked here; index.html is served at / (checked above),
    // and /trace-project.js is synthesized by the server rather than read from disk.
    const shipped = fs.readdirSync(fileURLToPath(new URL("../../web/", import.meta.url))).sort();
    assert.deepEqual(
      assets.map(([asset]) => asset.replace(/^\//, "")).filter(name => name !== "trace-project.js").sort(),
      shipped.filter(name => name !== "index.html"),
    );
    for (const [asset, contentType] of assets) {
      const res = await fetch(f.server.url + asset);
      assert.equal(res.status, 200, asset);
      assert.equal(res.headers.get("content-type"), contentType, asset);
      assert.equal(res.headers.get("cache-control"), "no-store", asset);
      assert.ok((await res.text()).length > 0, asset);
    }
    const indexHtml = await fetch(f.server.url + "/index.html");
    assert.equal(indexHtml.status, 200);
    assert.equal(indexHtml.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(indexHtml.headers.get("cache-control"), "no-store");
    assert.ok((await indexHtml.text()).includes(`<meta name="sf-daemon-token" content="${f.server.token}">`));

    assert.equal((await fetch(f.server.url + "/missing.js")).status, 404);
    assert.equal((await fetch(f.server.url + "/package.json")).status, 404);
    const wrongMethod = await fetch(f.server.url + "/app.js", { method: "POST" });
    assert.equal(wrongMethod.status, 405);
    assert.match(String((await wrongMethod.json()).error), /Method not allowed/);

    // Path traversal must never escape the packaged web directory.
    for (const raw of ["/..%2f..%2fpackage.json", "/..%5cpackage.json", "/../../package.json", "/%2e%2e/package.json"]) {
      const res = await fetch(f.server.url + raw);
      assert.ok([403, 404].includes(res.status), `${raw} -> ${res.status}`);
      const body = await res.text();
      assert.doesNotMatch(body, /"devDependencies"|"typescript"/);
    }
  });

  it("answers the panel and ops read endpoints without mutating the factory home", async t => {
    const f = await boot();
    t.after(f.close);
    const before = snapshotTree(f.home);

    // 16 endpoints referenced by web/*.js GET reads plus 4 endpoints that are part of the API
    // surface but never fetched by the web directory (exceptions, scheduler/status, agent-pool,
    // pool/runtime); exceptions only appears in web/ as ack/resolve writes and overview counts.
    const endpoints = [
      "/api/v1/health",
      "/api/v1/presets",
      "/api/v1/factories",
      "/api/v1/global/overview",
      "/api/v1/global/cost-coverage",
      "/api/v1/sessions",
      "/api/v1/notifications",
      "/api/v1/exceptions",
      "/api/v1/scopes/global",
      "/api/v1/adrs",
      "/api/v1/optimization/readiness",
      "/api/v1/optimization/profiles",
      "/api/v1/optimization/policies",
      "/api/v1/optimization/experiences",
      "/api/v1/optimization/calibration",
      "/api/v1/optimization/workflow-advice",
      "/api/v1/version/check?peers=0",
      "/api/v1/scheduler/status",
      "/api/v1/agent-pool",
      "/api/v1/pool/runtime",
    ];
    for (const endpoint of endpoints) {
      const res = await fetch(f.server.url + endpoint);
      assert.equal(res.status, 200, endpoint);
      const body = await res.json();
      assert.ok(body && typeof body === "object", endpoint);
      assert.ok(!JSON.stringify(body).includes(f.server.token), `${endpoint} must not echo the daemon token`);
    }

    // version/check runs with peers=0 so no host AetherDesk descriptor is probed; remote peers are skipped.
    const version = await (await fetch(f.server.url + "/api/v1/version/check?peers=0")).json();
    assert.ok(Array.isArray(version.targets));
    assert.ok(version.targets.some((target: { id: string; status: string }) => target.id === "aether-hub" && target.status === "offline"));

    const health = await (await fetch(f.server.url + "/api/v1/health")).json();
    assert.equal(health.ok, true);
    assert.equal(health.service, "software-factory");
    assert.equal(health.port, Number(new URL(f.server.url).port));
    assert.equal(health.homeDir, f.home);
    assert.equal(health.factoryCount, 1);
    assert.equal(health.sessionCount, 0);

    const factories = await (await fetch(f.server.url + "/api/v1/factories")).json();
    assert.equal(factories.defaultFactoryId, "smoke");
    assert.deepEqual(factories.factories.map((entry: { id: string }) => entry.id), ["smoke"]);
    assert.equal(factories.candidates, undefined);

    const discovery = await fetch(f.server.url + "/api/v1/factories?discover=1");
    assert.equal(discovery.status, 401);
    const discovered = await fetch(f.server.url + "/api/v1/factories?discover=1", {
      headers: { "x-sf-token": f.server.token },
    });
    assert.equal(discovered.status, 200);
    assert.ok(Array.isArray((await discovered.json()).candidates));

    const presets = await (await fetch(f.server.url + "/api/v1/presets")).json();
    assert.match(JSON.stringify(presets), /"minimal"/);

    assert.deepEqual(snapshotTree(f.home), before, "read-only panel endpoints must not write to the home directory");
  });

  it("guards every write action with the injected token and a same-origin caller", async t => {
    const f = await boot();
    t.after(f.close);
    const origin = new URL(f.server.url).origin;

    // Any /api/ route refuses a foreign browser origin, even for reads.
    for (const pathname of ["/api/v1/health", "/api/v1/factories"]) {
      const res = await fetch(f.server.url + pathname, { headers: { Origin: "https://example.invalid" } });
      assert.equal(res.status, 403, pathname);
      assert.equal((await res.json()).error, "Cross-origin access denied");
    }

    const ticket = "/api/v1/ws-ticket";
    assert.equal((await fetch(f.server.url + ticket)).status, 405);
    assert.equal((await fetch(f.server.url + ticket, { method: "POST", body: "{}" })).status, 401);
    assert.equal(
      (await fetch(f.server.url + ticket, { method: "POST", body: "{}", headers: { "x-sf-token": "wrong" } })).status,
      401,
    );
    assert.equal(
      (await fetch(f.server.url + ticket, {
        method: "POST",
        body: "{}",
        headers: { "x-sf-token": f.server.token, Origin: "https://example.invalid" },
      })).status,
      403,
    );
    const issued = await fetch(f.server.url + ticket, {
      method: "POST",
      body: "{}",
      headers: { "x-sf-token": f.server.token, Origin: origin },
    });
    assert.equal(issued.status, 200);
    assert.equal(typeof (await issued.json()).ticket, "string");

    const create = "/api/v1/factories/create";
    assert.equal(
      (await fetch(f.server.url + create, {
        method: "POST",
        body: JSON.stringify({ id: "second", preset: "minimal", transportMode: "local-only" }),
      })).status,
      401,
    );
    assert.equal(
      (await fetch(f.server.url + create, {
        method: "POST",
        body: JSON.stringify({ id: "second", preset: "minimal", transportMode: "local-only" }),
        headers: { "x-sf-token": f.server.token, Origin: "https://example.invalid" },
      })).status,
      403,
    );
    const created = await fetch(f.server.url + create, {
      method: "POST",
      body: JSON.stringify({ id: "second", preset: "minimal", transportMode: "local-only" }),
      headers: { "x-sf-token": f.server.token },
    });
    assert.equal(created.status, 201);
    assert.equal((await created.json()).id, "second");

    const unknown = await fetch(f.server.url + "/api/v1/not-a-route");
    assert.equal(unknown.status, 404);
    assert.match((await unknown.json()).error, /API route not found/);
  });
});
