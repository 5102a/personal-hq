import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AetherHubClient } from "../aether/hub-client.js";
import { writeJsonAtomic } from "../engine/gate.js";
import { execSilent } from "../exec/silent-exec.js";
import { defaultFactoryHomeDir, findPackageRoot } from "../kernel/registry.js";
import type {
  AetherHubConfig,
  DaemonDescriptor,
  TransportMode,
  VersionCoherenceReport,
  VersionMismatch,
  VersionTargetStatus,
} from "../types.js";
import { isPidAlive } from "./lock.js";

export interface BuildFingerprint {
  packageRoot: string;
  packageName: string;
  version: string;
  buildHash: string;
  webVersion: string;
  cliEntryPath: string;
  cliExists: boolean;
  webIndexPath: string;
  webIndexExists: boolean;
}

export interface GlobalCliProbeResult {
  found: boolean;
  path?: string | null;
  version?: string | null;
  buildHash?: string | null;
  detail?: string;
}

export interface InspectVersionCoherenceOptions {
  homeDir?: string;
  packageRoot?: string;
  webDir?: string;
  transportMode?: TransportMode;
  aetherHubConfig?: AetherHubConfig;
  aetherHubClient?: Pick<AetherHubClient, "checkHealth" | "discoverPeers">;
  probeRemotePeers?: boolean;
  probeGlobalCli?: () => Promise<GlobalCliProbeResult>;
  fetchTimeoutMs?: number;
}

export interface VersionSnapshot {
  id: string;
  version: string;
  buildHash: string;
  webVersion: string;
  packageRoot: string;
  recordedAt: string;
  note?: string;
  source: "manual" | "daemon_start" | "upgrade_plan" | "rollback";
  active?: boolean;
}

export interface VersionHistoryFile {
  apiVersion: "software-factory/v1";
  kind: "VersionHistory";
  currentId?: string;
  entries: VersionSnapshot[];
}

export interface VersionTransitionPlan {
  action: "upgrade" | "rollback" | "reconcile" | "noop";
  feasible: boolean;
  fromVersion: string;
  fromBuildHash: string;
  toVersion?: string;
  toBuildHash?: string;
  targetPackageRoot?: string;
  targetSnapshotId?: string;
  requiresDaemonRestart: boolean;
  steps: string[];
  warnings: string[];
  reason: string;
}

function hashFileMeta(filePath: string): { exists: boolean; size: number; sha256: string | null } {
  if (!fs.existsSync(filePath)) {
    return { exists: false, size: 0, sha256: null };
  }
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    return { exists: false, size: 0, sha256: null };
  }
  const bytes = fs.readFileSync(filePath);
  return {
    exists: true,
    size: bytes.length,
    sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
  };
}

// Include runtime contents and relative names, independent of installation path and filesystem order.
function treeDigest(dir: string, pattern: RegExp): string {
  const hash = crypto.createHash("sha256");
  if (fs.existsSync(dir)) {
    const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && pattern.test(entry.name))
      .map(entry => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
      .sort();
    for (const file of files) hash.update(JSON.stringify([file, hashFileMeta(path.join(dir, file)).sha256]));
  }
  return hash.digest("hex");
}

export function computeWebVersion(version: string, webDir: string, root = path.dirname(webDir)): string {
  if (!hashFileMeta(path.join(webDir, "index.html")).exists) return `${version}+missing`;
  const shared = hashFileMeta(path.join(root, "dist", "src", "trace", "project.js"));
  const hash = crypto.createHash("sha256").update(treeDigest(webDir, /\.(?:html|css|m?js|svg|ico|png|woff2?)$/i))
    .update(shared.sha256 ?? "missing").digest("hex");
  return `${version}+${hash.slice(0, 12)}`;
}

export function computeBuildFingerprint(
  packageRoot?: string,
  webDirOverride?: string
): BuildFingerprint {
  const root = path.resolve(packageRoot ?? findPackageRoot());
  const pkgPath = path.join(root, "package.json");
  let packageName = "@5102a/software-factory";
  let version = "0.0.0";

  if (fs.existsSync(pkgPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        name?: unknown;
        version?: unknown;
      };
      if (typeof parsed.name === "string" && parsed.name.trim()) {
        packageName = parsed.name.trim();
      }
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        version = parsed.version.trim();
      }
    } catch {
      // keep fallback metadata
    }
  }

  const cliEntryPath = path.join(root, "dist", "src", "cli.js");
  const webDir = path.resolve(webDirOverride ?? path.join(root, "web"));
  const webIndexPath = path.join(webDir, "index.html");

  const cliMeta = hashFileMeta(cliEntryPath);
  const webIndexMeta = hashFileMeta(webIndexPath);
  const webVersion = computeWebVersion(version, webDir, root);

  const canonical = JSON.stringify({
    packageName,
    version,
    runtime: treeDigest(path.join(root, "dist", "src"), /\.[cm]?js$/),
    runner: hashFileMeta(path.join(root, "scripts", "silent_exec.pyw")),
    webVersion,
  });
  const buildHash = crypto.createHash("sha256").update(canonical).digest("hex");

  return {
    packageRoot: root,
    packageName,
    version,
    buildHash,
    webVersion,
    cliEntryPath,
    cliExists: cliMeta.exists,
    webIndexPath,
    webIndexExists: webIndexMeta.exists,
  };
}

function readDescriptorSafe(homeDir: string): DaemonDescriptor | null {
  const descPath = path.join(homeDir, "daemon.json");
  if (!fs.existsSync(descPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(descPath, "utf8")) as Partial<DaemonDescriptor>;
    if (
      typeof parsed.pid !== "number" ||
      typeof parsed.url !== "string" ||
      typeof parsed.token !== "string"
    ) {
      return null;
    }
    return parsed as DaemonDescriptor;
  } catch {
    return null;
  }
}

export async function defaultProbeGlobalCli(): Promise<GlobalCliProbeResult> {
  const probeCmd = process.platform === "win32" ? "where.exe" : "which";
  const found = await execSilent({
    command: probeCmd,
    args: ["sf"],
    timeoutSec: 3,
    mode: "node-hidden",
  });
  if (found.exitCode !== 0 || !found.stdout.trim()) {
    return { found: false, detail: "sf not found on PATH" };
  }
  const resolvedPath = found.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!resolvedPath) {
    return { found: false, detail: "sf not found on PATH" };
  }

  const verRes = await execSilent({
    command: resolvedPath,
    args: ["--version", "--json"],
    timeoutSec: 4,
    mode: "auto",
  });
  if (verRes.exitCode === 0 && verRes.stdout.trim()) {
    const out = verRes.stdout.trim();
    try {
      const parsed = JSON.parse(out) as { version?: unknown; buildHash?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        return {
          found: true,
          path: resolvedPath,
          version: parsed.version.trim(),
          buildHash: typeof parsed.buildHash === "string" ? parsed.buildHash : null,
        };
      }
    } catch {
      const match = out.match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/);
      if (match) {
        return {
          found: true,
          path: resolvedPath,
          version: match[1]!,
          buildHash: null,
        };
      }
    }
  }

  return {
    found: true,
    path: resolvedPath,
    version: null,
    buildHash: null,
    detail: "sf found on PATH but did not report structured version",
  };
}

export async function inspectVersionCoherence(
  opts?: InspectVersionCoherenceOptions
): Promise<VersionCoherenceReport> {
  const homeDir = path.resolve(opts?.homeDir ?? defaultFactoryHomeDir());
  const fp = computeBuildFingerprint(opts?.packageRoot, opts?.webDir);
  const webDir = path.resolve(opts?.webDir ?? path.join(fp.packageRoot, "web"));
  const fetchTimeoutMs = opts?.fetchTimeoutMs ?? 2000;

  const targets: VersionTargetStatus[] = [];
  const mismatches: VersionMismatch[] = [];

  // 1. Local package/source version
  targets.push({
    id: "local-package",
    kind: "local_package",
    label: `Local package (${fp.packageName})`,
    status: "coherent",
    version: fp.version,
    buildHash: fp.buildHash,
    location: fp.packageRoot,
    reachable: true,
    detail: fp.cliExists ? "Built dist/src/cli.js present" : "dist/src/cli.js missing (not built)",
  });

  // 2. Running daemon (daemon.json + live /api/v1/health)
  const desc = readDescriptorSafe(homeDir);
  let daemonHealth: Record<string, unknown> | null = null;
  if (!desc) {
    targets.push({
      id: "running-daemon",
      kind: "running_daemon",
      label: "Running daemon",
      status: "offline",
      version: null,
      buildHash: null,
      location: path.join(homeDir, "daemon.json"),
      reachable: false,
      detail: "No daemon.json found",
    });
  } else {
    const pidAlive = isPidAlive(desc.pid);
    try {
      const resp = await fetch(`${desc.url.replace(/\/+$/, "")}/api/v1/health`, {
        signal: AbortSignal.timeout(fetchTimeoutMs),
      });
      if (resp.ok) {
        daemonHealth = (await resp.json()) as Record<string, unknown>;
      }
    } catch {
      daemonHealth = null;
    }

    if (daemonHealth) {
      const daemonVersion =
        typeof daemonHealth.version === "string"
          ? daemonHealth.version
          : desc.version ?? null;
      const daemonBuildHash =
        typeof daemonHealth.buildHash === "string"
          ? daemonHealth.buildHash
          : desc.buildHash ?? null;
      const daemonRoot =
        typeof daemonHealth.packageRoot === "string"
          ? daemonHealth.packageRoot
          : desc.packageRoot ?? null;

      if (!daemonVersion) {
        targets.push({
          id: "running-daemon",
          kind: "running_daemon",
          label: "Running daemon",
          status: "unknown",
          version: null,
          buildHash: daemonBuildHash,
          location: daemonRoot ?? desc.url,
          reachable: true,
          detail: "Daemon reachable but did not report version (legacy descriptor)",
        });
      } else if (
        daemonVersion !== fp.version ||
        (daemonBuildHash && daemonBuildHash !== fp.buildHash)
      ) {
        const reason =
          daemonVersion !== fp.version
            ? `Running daemon version ${daemonVersion} differs from local ${fp.version}`
            : `Running daemon buildHash ${daemonBuildHash?.slice(0, 12)} differs from local ${fp.buildHash.slice(0, 12)}`;
        targets.push({
          id: "running-daemon",
          kind: "running_daemon",
          label: "Running daemon",
          status: "mismatch",
          version: daemonVersion,
          buildHash: daemonBuildHash,
          location: daemonRoot ?? desc.url,
          reachable: true,
          detail: reason,
        });
        mismatches.push({
          targetId: "running-daemon",
          kind: "running_daemon",
          expectedVersion: fp.version,
          expectedBuildHash: fp.buildHash,
          actualVersion: daemonVersion,
          actualBuildHash: daemonBuildHash,
          reason,
        });
      } else {
        targets.push({
          id: "running-daemon",
          kind: "running_daemon",
          label: "Running daemon",
          status: "coherent",
          version: daemonVersion,
          buildHash: daemonBuildHash,
          location: daemonRoot ?? desc.url,
          reachable: true,
        });
      }
    } else {
      targets.push({
        id: "running-daemon",
        kind: "running_daemon",
        label: "Running daemon",
        status: pidAlive ? "unknown" : "offline",
        version: desc.version ?? null,
        buildHash: desc.buildHash ?? null,
        location: desc.packageRoot ?? desc.url,
        reachable: false,
        detail: pidAlive
          ? `PID ${desc.pid} alive but /api/v1/health unreachable`
          : `Stale daemon.json (PID ${desc.pid} not alive)`,
      });
    }
  }

  // 3. Web static assets
  const webIndex = path.join(webDir, "index.html");
  if (!fs.existsSync(webIndex)) {
    targets.push({
      id: "web-assets",
      kind: "web_assets",
      label: "Web static assets",
      status: "unknown",
      version: null,
      buildHash: null,
      location: webDir,
      reachable: false,
      detail: "web/index.html not found",
    });
  } else {
    const localWebVersion = fp.webVersion;
    const liveWebVersion =
      daemonHealth && typeof daemonHealth.webVersion === "string"
        ? daemonHealth.webVersion
        : null;
    if (liveWebVersion && liveWebVersion !== localWebVersion) {
      const reason = `Running daemon serves webVersion ${liveWebVersion}, expected ${localWebVersion}`;
      targets.push({
        id: "web-assets",
        kind: "web_assets",
        label: "Web static assets",
        status: "mismatch",
        version: liveWebVersion,
        location: webDir,
        reachable: true,
        detail: reason,
      });
      mismatches.push({
        targetId: "web-assets",
        kind: "web_assets",
        expectedVersion: localWebVersion,
        actualVersion: liveWebVersion,
        reason,
      });
    } else {
      targets.push({
        id: "web-assets",
        kind: "web_assets",
        label: "Web static assets",
        status: "coherent",
        version: localWebVersion,
        location: webDir,
        reachable: true,
      });
    }
  }

  // 4. Global sf CLI on PATH
  const cliProbe = opts?.probeGlobalCli
    ? await opts.probeGlobalCli()
    : await defaultProbeGlobalCli();
  if (!cliProbe.found) {
    targets.push({
      id: "global-cli",
      kind: "global_cli",
      label: "Global sf CLI",
      status: "unknown",
      version: null,
      buildHash: null,
      location: null,
      reachable: false,
      detail: cliProbe.detail ?? "sf not found on PATH",
    });
  } else if (!cliProbe.version) {
    targets.push({
      id: "global-cli",
      kind: "global_cli",
      label: "Global sf CLI",
      status: "unknown",
      version: null,
      buildHash: cliProbe.buildHash ?? null,
      location: cliProbe.path ?? null,
      reachable: true,
      detail: cliProbe.detail ?? "Global sf CLI version unknown",
    });
  } else if (
    cliProbe.version !== fp.version ||
    (cliProbe.buildHash && cliProbe.buildHash !== fp.buildHash)
  ) {
    const reason =
      cliProbe.version !== fp.version
        ? `Global sf CLI version ${cliProbe.version} differs from local ${fp.version}`
        : `Global sf CLI buildHash ${cliProbe.buildHash?.slice(0, 12)} differs from local ${fp.buildHash.slice(0, 12)}`;
    targets.push({
      id: "global-cli",
      kind: "global_cli",
      label: "Global sf CLI",
      status: "mismatch",
      version: cliProbe.version,
      buildHash: cliProbe.buildHash ?? null,
      location: cliProbe.path ?? null,
      reachable: true,
      detail: reason,
    });
    mismatches.push({
      targetId: "global-cli",
      kind: "global_cli",
      expectedVersion: fp.version,
      expectedBuildHash: fp.buildHash,
      actualVersion: cliProbe.version,
      actualBuildHash: cliProbe.buildHash ?? null,
      reason,
    });
  } else {
    targets.push({
      id: "global-cli",
      kind: "global_cli",
      label: "Global sf CLI",
      status: "coherent",
      version: cliProbe.version,
      buildHash: cliProbe.buildHash ?? null,
      location: cliProbe.path ?? null,
      reachable: true,
    });
  }

  // 5. Remote AetherDesk peers
  if (opts?.transportMode === "local-only" || opts?.probeRemotePeers === false) {
    targets.push({
      id: "aether-hub",
      kind: "remote_peer",
      label: "AetherDesk peers",
      status: "offline",
      version: null,
      reachable: false,
      detail:
        opts?.transportMode === "local-only"
          ? "Disabled (local-only transportMode)"
          : "Remote peer probe skipped",
    });
  } else {
    const hub = opts?.aetherHubClient ?? new AetherHubClient(opts?.aetherHubConfig);
    try {
      const hubHealth = await hub.checkHealth();
      if (!hubHealth.online) {
        targets.push({
          id: "aether-hub",
          kind: "remote_peer",
          label: "AetherDesk peers",
          status: "offline",
          version: null,
          location: hubHealth.baseUrl ?? hubHealth.descriptorPath,
          reachable: false,
          detail: hubHealth.error ?? "AetherDesk Hub offline",
        });
      } else {
        let peers: Awaited<ReturnType<AetherHubClient["discoverPeers"]>> = [];
        let peerProbeError: string | undefined;
        try {
          peers = await hub.discoverPeers(4);
        } catch (err) {
          peerProbeError = err instanceof Error ? err.message : String(err);
        }

        if (peerProbeError) {
          targets.push({
            id: "aether-hub",
            kind: "remote_peer",
            label: hubHealth.deviceName ?? "AetherDesk Hub",
            status: "unknown",
            version: null,
            location: hubHealth.baseUrl ?? null,
            reachable: true,
            detail: `Peer discovery failed: ${peerProbeError}`,
          });
        } else if (peers.length === 0) {
          targets.push({
            id: "aether-hub",
            kind: "remote_peer",
            label: hubHealth.deviceName ?? "AetherDesk Hub",
            status: "unknown",
            version: null,
            location: hubHealth.baseUrl ?? null,
            reachable: true,
            detail: "AetherDesk Hub online; no remote peers reported",
          });
        } else {
          for (const peer of peers) {
            const peerMeta = peer as unknown as Record<string, unknown>;
            const peerVersion =
              typeof peerMeta.sfVersion === "string"
                ? peerMeta.sfVersion
                : typeof peerMeta.sf_version === "string"
                  ? peerMeta.sf_version
                  : typeof peerMeta.version === "string"
                    ? peerMeta.version
                    : null;
            const peerBuildHash =
              typeof peerMeta.sfBuildHash === "string"
                ? peerMeta.sfBuildHash
                : typeof peerMeta.buildHash === "string"
                  ? peerMeta.buildHash
                  : null;

            if (!peer.online) {
              targets.push({
                id: `peer:${peer.peer_id}`,
                kind: "remote_peer",
                label: peer.peer_label,
                status: "offline",
                version: peerVersion,
                buildHash: peerBuildHash,
                reachable: false,
                detail: peer.error ?? "Peer offline",
              });
            } else if (!peerVersion) {
              targets.push({
                id: `peer:${peer.peer_id}`,
                kind: "remote_peer",
                label: peer.peer_label,
                status: "unknown",
                version: null,
                buildHash: peerBuildHash,
                reachable: true,
                detail: "Peer online (software-factory version not advertised)",
              });
            } else if (
              peerVersion !== fp.version ||
              (peerBuildHash && peerBuildHash !== fp.buildHash)
            ) {
              const reason =
                peerVersion !== fp.version
                  ? `Remote peer '${peer.peer_label}' version ${peerVersion} differs from local ${fp.version}`
                  : `Remote peer '${peer.peer_label}' buildHash differs from local`;
              targets.push({
                id: `peer:${peer.peer_id}`,
                kind: "remote_peer",
                label: peer.peer_label,
                status: "mismatch",
                version: peerVersion,
                buildHash: peerBuildHash,
                reachable: true,
                detail: reason,
              });
              mismatches.push({
                targetId: `peer:${peer.peer_id}`,
                kind: "remote_peer",
                expectedVersion: fp.version,
                expectedBuildHash: fp.buildHash,
                actualVersion: peerVersion,
                actualBuildHash: peerBuildHash,
                reason,
              });
            } else {
              targets.push({
                id: `peer:${peer.peer_id}`,
                kind: "remote_peer",
                label: peer.peer_label,
                status: "coherent",
                version: peerVersion,
                buildHash: peerBuildHash,
                reachable: true,
              });
            }
          }
        }
      }
    } catch (err) {
      targets.push({
        id: "aether-hub",
        kind: "remote_peer",
        label: "AetherDesk peers",
        status: "unknown",
        version: null,
        reachable: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    checkedAt: new Date().toISOString(),
    coherent: mismatches.length === 0,
    localVersion: fp.version,
    localBuildHash: fp.buildHash,
    localWebVersion: fp.webVersion,
    packageRoot: fp.packageRoot,
    mismatches,
    targets,
  };
}

export function resolveVersionHistoryPath(homeDir?: string): string {
  return path.join(path.resolve(homeDir ?? defaultFactoryHomeDir()), "version-history.json");
}

export function readVersionHistory(homeDir?: string): VersionHistoryFile {
  const historyPath = resolveVersionHistoryPath(homeDir);
  if (!fs.existsSync(historyPath)) {
    return {
      apiVersion: "software-factory/v1",
      kind: "VersionHistory",
      entries: [],
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(historyPath, "utf8")) as Partial<VersionHistoryFile>;
    const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
    return {
      apiVersion: "software-factory/v1",
      kind: "VersionHistory",
      currentId: typeof parsed.currentId === "string" ? parsed.currentId : undefined,
      entries,
    };
  } catch {
    return {
      apiVersion: "software-factory/v1",
      kind: "VersionHistory",
      entries: [],
    };
  }
}

export function recordVersionSnapshot(opts?: {
  homeDir?: string;
  packageRoot?: string;
  note?: string;
  source?: VersionSnapshot["source"];
}): {
  historyPath: string;
  snapshot: VersionSnapshot;
  history: VersionHistoryFile;
} {
  const homeDir = path.resolve(opts?.homeDir ?? defaultFactoryHomeDir());
  const historyPath = resolveVersionHistoryPath(homeDir);
  const fp = computeBuildFingerprint(opts?.packageRoot);
  const existing = readVersionHistory(homeDir);

  const id = `v-${fp.version}-${fp.buildHash.slice(0, 8)}-${Date.now().toString(36)}`;
  const snapshot: VersionSnapshot = {
    id,
    version: fp.version,
    buildHash: fp.buildHash,
    webVersion: fp.webVersion,
    packageRoot: fp.packageRoot,
    recordedAt: new Date().toISOString(),
    ...(opts?.note ? { note: opts.note } : {}),
    source: opts?.source ?? "manual",
    active: true,
  };

  const entries: VersionSnapshot[] = existing.entries.map((e) => ({ ...e, active: false }));
  entries.unshift(snapshot);
  const trimmed = entries.slice(0, 50);

  const next: VersionHistoryFile = {
    apiVersion: "software-factory/v1",
    kind: "VersionHistory",
    currentId: snapshot.id,
    entries: trimmed,
  };
  writeJsonAtomic(historyPath, next);
  return { historyPath, snapshot, history: next };
}

export function planUpgradeOrRollback(opts?: {
  homeDir?: string;
  packageRoot?: string;
  action?: "upgrade" | "rollback";
  targetVersion?: string;
  targetId?: string;
  coherence?: VersionCoherenceReport;
  daemonRunning?: boolean;
}): VersionTransitionPlan {
  const homeDir = path.resolve(opts?.homeDir ?? defaultFactoryHomeDir());
  const fp = computeBuildFingerprint(opts?.packageRoot);
  const history = readVersionHistory(homeDir);
  const daemonRunning =
    opts?.daemonRunning ??
    Boolean(readDescriptorSafe(homeDir) && isPidAlive(readDescriptorSafe(homeDir)!.pid));

  if (opts?.action === "rollback" || opts?.targetId) {
    const candidate = history.entries.find((entry) => {
      if (opts?.targetId) return entry.id === opts.targetId;
      if (opts?.targetVersion) {
        return entry.version === opts.targetVersion && entry.id !== history.currentId;
      }
      return entry.id !== history.currentId && (entry.version !== fp.version || entry.buildHash !== fp.buildHash);
    }) ?? history.entries.find((entry) => entry.id !== history.currentId);

    if (!candidate) {
      return {
        action: "rollback",
        feasible: false,
        fromVersion: fp.version,
        fromBuildHash: fp.buildHash,
        requiresDaemonRestart: daemonRunning,
        steps: [],
        warnings: ["No previous snapshot found in version-history.json."],
        reason: "No rollback target available in local version history.",
      };
    }

    const warnings: string[] = [];
    if (!fs.existsSync(candidate.packageRoot)) {
      warnings.push(`Recorded packageRoot no longer exists on disk: ${candidate.packageRoot}`);
    }
    const steps: string[] = [];
    if (daemonRunning) {
      steps.push("Stop running daemon cleanly: sf daemon stop");
    }
    steps.push(`Restore or install package @5102a/software-factory@${candidate.version} (snapshot ${candidate.id})`);
    steps.push("Verify version coherence: sf version check");
    if (daemonRunning) {
      steps.push("Start daemon explicitly: sf daemon start");
    }

    return {
      action: "rollback",
      feasible: true,
      fromVersion: fp.version,
      fromBuildHash: fp.buildHash,
      toVersion: candidate.version,
      toBuildHash: candidate.buildHash,
      targetPackageRoot: candidate.packageRoot,
      targetSnapshotId: candidate.id,
      requiresDaemonRestart: daemonRunning,
      steps,
      warnings,
      reason: `Planned rollback from ${fp.version} (${fp.buildHash.slice(0, 12)}) to snapshot ${candidate.id} (${candidate.version}).`,
    };
  }

  const targetVersion = opts?.targetVersion?.trim();
  const mismatches = opts?.coherence?.mismatches ?? [];
  if (!targetVersion && mismatches.length === 0) {
    return {
      action: "noop",
      feasible: true,
      fromVersion: fp.version,
      fromBuildHash: fp.buildHash,
      toVersion: fp.version,
      toBuildHash: fp.buildHash,
      requiresDaemonRestart: false,
      steps: [],
      warnings: [],
      reason: "All inspected targets are coherent with local version.",
    };
  }

  const steps: string[] = [];
  if (daemonRunning) {
    steps.push("Stop running daemon cleanly: sf daemon stop");
  }
  if (targetVersion && targetVersion !== fp.version) {
    steps.push(`Install or build target version ${targetVersion}`);
  } else {
    steps.push("Rebuild local package (`pnpm run build`) and reinstall global `sf` CLI if mismatched");
  }
  steps.push("Verify version coherence across targets: sf version check");
  if (daemonRunning) {
    steps.push("Restart daemon explicitly: sf daemon start");
  }

  return {
    action: targetVersion && targetVersion !== fp.version ? "upgrade" : "reconcile",
    feasible: true,
    fromVersion: fp.version,
    fromBuildHash: fp.buildHash,
    ...(targetVersion ? { toVersion: targetVersion } : { toVersion: fp.version, toBuildHash: fp.buildHash }),
    requiresDaemonRestart: daemonRunning,
    steps,
    warnings: mismatches.map((m) => m.reason),
    reason: targetVersion
      ? `Planned upgrade from ${fp.version} to ${targetVersion} without mutating running daemon.`
      : `Planned reconciliation for ${mismatches.length} version mismatch(es) without mutating running daemon.`,
  };
}

export function rollbackVersion(opts?: {
  homeDir?: string;
  packageRoot?: string;
  targetId?: string;
  targetVersion?: string;
  dryRun?: boolean;
}): {
  dryRun: boolean;
  historyPath: string;
  plan: VersionTransitionPlan;
  rolledBackTo: VersionSnapshot;
  history: VersionHistoryFile;
  restartRequired: boolean;
} {
  const homeDir = path.resolve(opts?.homeDir ?? defaultFactoryHomeDir());
  const historyPath = resolveVersionHistoryPath(homeDir);
  const history = readVersionHistory(homeDir);
  const plan = planUpgradeOrRollback({
    homeDir,
    packageRoot: opts?.packageRoot,
    action: "rollback",
    targetId: opts?.targetId,
    targetVersion: opts?.targetVersion,
  });

  if (!plan.feasible || !plan.targetSnapshotId) {
    throw new Error(plan.reason);
  }

  const target = history.entries.find((e) => e.id === plan.targetSnapshotId);
  if (!target) {
    throw new Error(`Rollback target snapshot not found: ${plan.targetSnapshotId}`);
  }

  if (opts?.dryRun) {
    return {
      dryRun: true,
      historyPath,
      plan,
      rolledBackTo: target,
      history,
      restartRequired: plan.requiresDaemonRestart,
    };
  }

  const nextEntries = history.entries.map((entry) => ({
    ...entry,
    active: entry.id === target.id,
  }));
  const nextHistory: VersionHistoryFile = {
    apiVersion: "software-factory/v1",
    kind: "VersionHistory",
    currentId: target.id,
    entries: nextEntries,
  };
  writeJsonAtomic(historyPath, nextHistory);

  return {
    dryRun: false,
    historyPath,
    plan,
    rolledBackTo: { ...target, active: true },
    history: nextHistory,
    restartRequired: plan.requiresDaemonRestart,
  };
}
