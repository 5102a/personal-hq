import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  isProviderCompatibleWithTransport,
  loadFactoryConfig,
  validateFactoryConfig,
} from "../src/config/loader.js";
import type { ProviderConfig } from "../src/types.js";

/**
 * Offline regression for the single transport track (P1-3).
 * A factory declares exactly one track; every provider that belongs to the
 * other track must be refused loudly instead of silently degrading.
 */

const hubProvider: ProviderConfig = { kind: "aether-a2a", peer: "local", agentId: "codex" };
const remoteHubProvider: ProviderConfig = { kind: "aether-a2a", peer: "MacBook-Pro", agentId: "claude" };
const localCliProvider: ProviderConfig = { kind: "local-cli", preset: "codex" };
const cliAgentProvider: ProviderConfig = { kind: "cli-agent", command: "node", args: ["agent.js"] };
const mockProvider: ProviderConfig = { kind: "mock" };

function roles(provider: string) {
  return {
    planner: { primary: provider },
    builder: { primary: provider },
    reviewer: { primary: provider },
  };
}

function config(runtime: Record<string, unknown> | undefined, providers: Record<string, unknown>, roleProvider: string) {
  return {
    apiVersion: "software-factory/v1",
    kind: "FactoryConfig",
    metadata: { name: "track-fixture" },
    ...(runtime ? { runtime } : {}),
    providers,
    roles: roles(roleProvider),
  };
}

describe("single transport track validation", () => {
  it("refuses every local-track provider kind when the factory declares aether-hub", () => {
    for (const [id, provider] of [["direct", localCliProvider], ["agent", cliAgentProvider]] as const) {
      const res = validateFactoryConfig(
        config({ transportMode: "aether-hub" }, { hub: hubProvider, [id]: provider }, "hub"),
      );
      assert.equal(res.valid, false, `${id} must be refused under aether-hub`);
      const issue = res.issues.find(i => i.path === `providers.${id}.kind`);
      assert.ok(issue, `expected an issue at providers.${id}.kind`);
      assert.match(issue.message, /aether-hub/);
      assert.equal(res.issues.filter(i => i.path === "providers.hub.kind").length, 0);
    }
  });

  it("refuses aether-a2a providers when the factory declares local-only", () => {
    const res = validateFactoryConfig(
      config({ transportMode: "local-only" }, { hub: hubProvider, remote: remoteHubProvider, direct: localCliProvider }, "direct"),
    );
    assert.equal(res.valid, false);
    assert.deepEqual(
      res.issues.map(i => i.path).sort(),
      ["providers.hub.kind", "providers.remote.kind"],
    );
    for (const issue of res.issues) assert.match(issue.message, /local-only/);
  });

  it("reports both directions at once for a factory that mixes the two tracks", () => {
    const mixed = validateFactoryConfig(
      config({ transportMode: "aether-hub" }, { hub: hubProvider, direct: localCliProvider }, "hub"),
    );
    const switched = validateFactoryConfig(
      config({ transportMode: "local-only" }, { hub: hubProvider, direct: localCliProvider }, "direct"),
    );
    assert.deepEqual(mixed.issues.map(i => i.path), ["providers.direct.kind"]);
    assert.deepEqual(switched.issues.map(i => i.path), ["providers.hub.kind"]);
  });

  it("accepts a factory that stays on one track", () => {
    const hub = validateFactoryConfig(
      config({ transportMode: "aether-hub" }, { hub: hubProvider, remote: remoteHubProvider }, "hub"),
    );
    const local = validateFactoryConfig(
      config({ transportMode: "local-only" }, { direct: localCliProvider, agent: cliAgentProvider }, "direct"),
    );
    assert.deepEqual(hub.issues, []);
    assert.equal(hub.valid, true);
    assert.deepEqual(local.issues, []);
    assert.equal(local.valid, true);
  });

  it("fails closed on an unknown transportMode instead of enforcing a guessed track", () => {
    for (const transportMode of ["dual", "AETHER-HUB", "aether_hub", "", " aether-hub", null, 1, true, ["aether-hub"]]) {
      const res = validateFactoryConfig(
        config({ transportMode }, { hub: hubProvider, direct: localCliProvider }, "hub"),
      );
      assert.equal(res.valid, false, `transportMode ${JSON.stringify(transportMode)} must be invalid`);
      assert.ok(
        res.issues.some(i => i.path === "runtime.transportMode"),
        `expected a runtime.transportMode issue for ${JSON.stringify(transportMode)}`,
      );
      // An unknown mode never silently selects a track: no provider is quietly accepted.
      assert.equal(res.issues.filter(i => i.path.endsWith(".kind")).length, 0);
      assert.equal(res.config, undefined);
    }
  });

  it("applies no single-track constraint when transportMode is absent, and says so", () => {
    const res = validateFactoryConfig(
      config(undefined, { hub: hubProvider, direct: localCliProvider }, "hub"),
    );
    assert.deepEqual(res.issues, []);
    assert.equal(res.valid, true);
    assert.equal(isProviderCompatibleWithTransport(localCliProvider, undefined), true);
    assert.equal(isProviderCompatibleWithTransport(hubProvider, undefined), true);
  });

  it("classifies every provider kind against both tracks", () => {
    const table: Array<[ProviderConfig, "aether-hub" | "local-only", boolean]> = [
      [hubProvider, "aether-hub", true],
      [remoteHubProvider, "aether-hub", true],
      [localCliProvider, "aether-hub", false],
      [cliAgentProvider, "aether-hub", false],
      [hubProvider, "local-only", false],
      [remoteHubProvider, "local-only", false],
      [localCliProvider, "local-only", true],
      [cliAgentProvider, "local-only", true],
      [mockProvider, "aether-hub", true],
      [mockProvider, "local-only", true],
    ];
    for (const [provider, mode, expected] of table) {
      assert.equal(
        isProviderCompatibleWithTransport(provider, mode),
        expected,
        `${provider.kind} under ${mode}`,
      );
    }
  });
});

describe("switching a factory between tracks", () => {
  const pool = `apiVersion: software-factory/v1
kind: AgentPoolConfig
metadata:
  name: Shared Pool
providers:
  hub-codex:
    kind: aether-a2a
    peer: local
    agentId: codex
  mac-claude:
    kind: aether-a2a
    peer: MacBook-Pro
    agentId: claude
  direct-codex:
    kind: local-cli
    preset: codex
  direct-agent:
    kind: cli-agent
    command: node
    args:
      - agent.js
`;

  function factoryYaml(transportMode: string, roleProviders: string[], extra = ""): string {
    return `apiVersion: software-factory/v1
kind: FactoryConfig
metadata:
  name: Switching Factory
runtime:
  runsDir: ./runs
  transportMode: ${transportMode}
  useSharedAgentPool: true
${extra}roles:
  planner:
    primary: ${roleProviders[0]}
  builder:
    primary: ${roleProviders[1]}
  reviewer:
    primary: ${roleProviders[2]}
`;
  }

  function fixture(): { root: string; poolPath: string; configPath: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-track-switch-"));
    const poolPath = path.join(root, "agents.yaml");
    const configPath = path.join(root, "factory.yaml");
    fs.writeFileSync(poolPath, pool, "utf8");
    return { root, poolPath, configPath };
  }

  it("inherits only track-compatible shared providers and flips the set when the factory switches", () => {
    const { root, poolPath, configPath } = fixture();
    try {
      fs.writeFileSync(configPath, factoryYaml("aether-hub", ["hub-codex", "hub-codex", "mac-claude"]), "utf8");
      const onHub = loadFactoryConfig(configPath, { sharedPoolPath: poolPath });
      assert.deepEqual(Object.keys(onHub.providers).sort(), ["hub-codex", "mac-claude"]);
      assert.equal(onHub.runtime.transportMode, "aether-hub");

      // Same factory, same shared pool, switched to the local track.
      fs.writeFileSync(configPath, factoryYaml("local-only", ["direct-codex", "direct-codex", "direct-agent"]), "utf8");
      const onLocal = loadFactoryConfig(configPath, { sharedPoolPath: poolPath });
      assert.deepEqual(Object.keys(onLocal.providers).sort(), ["direct-agent", "direct-codex"]);
      assert.equal(onLocal.runtime.transportMode, "local-only");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a switched factory whose roles still route to the other track", () => {
    const { root, poolPath, configPath } = fixture();
    try {
      fs.writeFileSync(configPath, factoryYaml("local-only", ["hub-codex", "direct-codex", "direct-codex"]), "utf8");
      assert.throws(
        () => loadFactoryConfig(configPath, { sharedPoolPath: poolPath }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /Invalid FactoryConfig/);
          assert.match(error.message, /roles\.planner\.primary: References unknown provider 'hub-codex'/);
          return true;
        },
      );

      fs.writeFileSync(configPath, factoryYaml("aether-hub", ["direct-agent", "hub-codex", "hub-codex"]), "utf8");
      assert.throws(
        () => loadFactoryConfig(configPath, { sharedPoolPath: poolPath }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /roles\.planner\.primary: References unknown provider 'direct-agent'/);
          return true;
        },
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("never silently drops a factory's own provider that belongs to the other track", () => {
    const { root, poolPath, configPath } = fixture();
    try {
      const declared = `providers:
  own-direct:
    kind: local-cli
    preset: codex
`;
      fs.writeFileSync(
        configPath,
        factoryYaml("aether-hub", ["hub-codex", "hub-codex", "hub-codex"], declared),
        "utf8",
      );
      assert.throws(
        () => loadFactoryConfig(configPath, { sharedPoolPath: poolPath }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /Invalid FactoryConfig/);
          assert.match(error.message, /providers\.own-direct\.kind/);
          return true;
        },
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores the shared pool entirely when the factory opts out", () => {
    const { root, poolPath, configPath } = fixture();
    try {
      fs.writeFileSync(
        configPath,
        factoryYaml("aether-hub", ["hub-codex", "hub-codex", "hub-codex"]).replace(
          "useSharedAgentPool: true",
          "useSharedAgentPool: false",
        ),
        "utf8",
      );
      assert.throws(
        () => loadFactoryConfig(configPath, { sharedPoolPath: poolPath }),
        /References unknown provider 'hub-codex'/,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
