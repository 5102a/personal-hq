/**
 * M2-06 Windows NSIS `unsigned-dev` packaging + SHA256 manifest + artifact scan.
 *
 * Runs `tauri build --target x86_64-pc-windows-msvc --bundles nsis` (Windows x64
 * NSIS only), locates the produced
 * installer, writes a SHA256 manifest plus a machine-readable bundle manifest to
 * an ignored output directory, and scans the installer for:
 * - absolute host/user paths that would leak the build machine,
 * - credential-shaped constants (bearer tokens, private keys, token-ish keys),
 * - embedded inline source maps, external `.map` files, and generic `.map`
 *   files in the frontend distribution,
 * - a UAC-requiring installer manifest (`requireAdministrator` / `RequestExecutionLevel admin`).
 *
 * It never signs, never uploads, never installs anything and never touches the
 * network beyond what the Tauri CLI itself needs for the NSIS toolchain.
 *
 * Usage:
 *   node scripts/package-win.mjs [--out <dir>] [--skip-build] [--installer <file>]
 *   node scripts/package-win.mjs --verify-manifest <dir|bundle-manifest.json|SHA256SUMS.txt> [--installer <file>]
 *   node scripts/package-win.mjs --scan-file <file>
 *
 * Exit codes:
 *   0 = installer produced (or reused) and the artifact scan passed
 *   1 = artifact scan failed (fail-closed; manifest still written with findings)
 *   2 = usage / configuration error
 *   3 = build failed
 */

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(SCRIPT_DIR, "..");
const TAURI_DIR = path.join(DESKTOP_ROOT, "src-tauri");
const TAURI_CONF = path.join(TAURI_DIR, "tauri.conf.json");
const TAURI_CLI = path.join(DESKTOP_ROOT, "node_modules", "@tauri-apps", "cli", "tauri.js");
const DEFAULT_OUT = path.join(DESKTOP_ROOT, "dist-bundle");

const EXIT_OK = 0;
const EXIT_SCAN_FAILED = 1;
const EXIT_USAGE = 2;
const EXIT_BUILD_FAILED = 3;
const TARGET_TRIPLE = "x86_64-pc-windows-msvc";

/** Credential-shaped literals that must never reach the shipped installer. */
const FORBIDDEN_PATTERNS = [
  { id: "absolute-windows-user-path", re: /[A-Za-z]:[\\/](?:Users|Documents and Settings)[\\/]/gi },
  { id: "absolute-unc-user-path", re: /\\\\[A-Za-z0-9._-]+\\Users\\/gi },
  { id: "absolute-posix-home-path", re: /\/home\/[A-Za-z0-9._-]+\//g },
  { id: "private-key-block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { id: "bearer-credential", re: /Bearer\s+[A-Za-z0-9._\-+/=]{20,}/g },
  { id: "sf-daemon-token", re: /sf-daemon-token/gi },
  // Field/key *names* (`auth_token` in the AD Hub schema and in redaction regexes) are
  // expected; only a literal value assigned to the key is a credential leak.
  { id: "auth-token-value", re: /auth[_-]?token["']?\s*[:=]\s*["']?[A-Za-z0-9._\-]{12,}/gi },
  { id: "assigned-api-key", re: /(?:api[_-]?key|secret)\s*[:=]\s*["'][A-Za-z0-9_\-]{16,}["']/gi },
  { id: "inline-source-map", re: /sourceMappingURL=data:application\/json/gi },
  { id: "uac-require-administrator", re: /requestedExecutionLevel\s+level\s*=\s*"requireAdministrator"/g },
  { id: "nsis-admin-execution-level", re: /RequestExecutionLevel\s+admin/gi },
  { id: "uac-highest-available", re: /requestedExecutionLevel\s+level\s*=\s*"highestAvailable"/g },
  { id: "source-map-url", re: /sourceMappingURL=(?!data:application\/json)/gi },
];

/** Informational literals that legitimately appear as config file names / header names. */
const INFORMATIONAL_PATTERNS = [
  { id: "daemon-json-reference", re: /daemon\.json/g },
  { id: "agent-hub-json-reference", re: /agent-hub\.json/g },
  { id: "bearer-header-name", re: /Bearer/g },
  { id: "auth-token-key-name", re: /auth[_-]?token/gi },
];

function parseArgs(argv) {
  const options = {
    out: DEFAULT_OUT,
    skipBuild: false,
    installer: null,
    scanFile: null,
    verifyManifest: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out") {
      options.out = path.resolve(argv[++i] ?? "");
    } else if (arg === "--skip-build") {
      options.skipBuild = true;
    } else if (arg === "--installer") {
      options.installer = path.resolve(argv[++i] ?? "");
    } else if (arg === "--scan-file") {
      options.scanFile = path.resolve(argv[++i] ?? "");
    } else if (arg === "--verify-manifest") {
      const target = argv[++i];
      if (!target) throw new Error("--verify-manifest requires a directory or file path");
      options.verifyManifest = path.resolve(target);
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

function readTauriConf() {
  return JSON.parse(fs.readFileSync(TAURI_CONF, "utf8"));
}

/** Fail-closed assertion that the committed bundle config stays `unsigned-dev` + user level. */
function assertBundleConfig(conf) {
  const bundle = conf.bundle ?? {};
  const nsis = bundle.windows?.nsis ?? {};
  const problems = [];
  if (bundle.active !== true) problems.push("bundle.active must be true");
  if (JSON.stringify(bundle.targets) !== JSON.stringify(["nsis"])) {
    problems.push(`bundle.targets must be exactly ["nsis"], got ${JSON.stringify(bundle.targets)}`);
  }
  if (bundle.createUpdaterArtifacts !== false) {
    problems.push("bundle.createUpdaterArtifacts must be false (no auto-update channel)");
  }
  if (nsis.installMode !== "currentUser") {
    problems.push(`bundle.windows.nsis.installMode must be "currentUser", got ${JSON.stringify(nsis.installMode)}`);
  }
  if (
    bundle.signCommand ||
    bundle.sign ||
    bundle.windows?.certificateThumbprint ||
    bundle.windows?.signCommand ||
    bundle.windows?.timestampUrl ||
    bundle.windows?.digestAlgorithm
  ) {
    problems.push("signing configuration must stay absent (unsigned-dev)");
  }
  if (conf.identifier !== "io.github.5102a.personal-hq.desktop") {
    problems.push(`unexpected bundle identifier: ${JSON.stringify(conf.identifier)}`);
  }
  return problems;
}

/**
 * Release builds must not embed the build machine's absolute paths (panic
 * locations and debuginfo of this crate and of every dependency). `--remap-path-prefix`
 * rewrites the recorded prefixes only; file resolution is unaffected.
 */
function remapRustFlags() {
  const cargoHome = process.env.CARGO_HOME ?? path.join(os.homedir(), ".cargo");
  const prefixes = [cargoHome, DESKTOP_ROOT, os.homedir()];
  const flags = prefixes
    .filter((prefix) => prefix && prefix !== path.parse(prefix).root)
    .map((prefix) => `--remap-path-prefix=${prefix}=<redacted>`);
  const inherited = [
    ...(process.env.CARGO_ENCODED_RUSTFLAGS ?? "").split("\u001f"),
    ...(process.env.RUSTFLAGS ?? "").split(/\s+/),
  ].filter(Boolean);
  return [...inherited, ...flags];
}

function runBuild(logPath) {
  if (!fs.existsSync(TAURI_CLI)) {
    throw new Error(`Tauri CLI not found at ${TAURI_CLI}; run pnpm --dir apps/desktop install --frozen-lockfile first`);
  }
  // `CARGO_ENCODED_RUSTFLAGS` is unit-separator delimited, so prefixes containing
  // spaces survive; plain `RUSTFLAGS` is whitespace split and cannot carry them.
  const rustflags = remapRustFlags();
  // Tauri CLI parses `--ci` as a boolean string (`true`/`false`), not `1`.
  const childEnv = { ...process.env, CI: process.env.CI ?? "true" };
  delete childEnv.RUSTFLAGS;
  childEnv.CARGO_ENCODED_RUSTFLAGS = rustflags.join("\u001f");
  const result = spawnSync(
    process.execPath,
    [TAURI_CLI, "build", "--target", TARGET_TRIPLE, "--bundles", "nsis", "--no-sign"],
    {
    cwd: DESKTOP_ROOT,
    windowsHide: true,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: childEnv,
    },
  );
  fs.writeFileSync(
    logPath,
    `[CARGO_ENCODED_RUSTFLAGS] ${rustflags.join(" ")}\n${result.stdout ?? ""}\n${result.stderr ?? ""}\n[exit=${result.status}]\n`,
    "utf8",
  );
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function findInstaller() {
  const dirs = [
    path.join(TAURI_DIR, "target", TARGET_TRIPLE, "release", "bundle", "nsis"),
    path.join(TAURI_DIR, "target", "release", "bundle", "nsis"),
  ];
  const candidates = [];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!name.toLowerCase().endsWith(".exe")) continue;
      const full = path.join(dir, name);
      candidates.push({ full, mtimeMs: fs.statSync(full).mtimeMs });
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.full ?? null;
}

function findHostExecutable() {
  const candidates = [
    path.join(TAURI_DIR, "target", TARGET_TRIPLE, "release", "personal-hq-desktop.exe"),
    path.join(TAURI_DIR, "target", "release", "personal-hq-desktop.exe"),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

function scanArtifact(buffer) {
  const text = buffer.toString("latin1");
  const forbidden = FORBIDDEN_PATTERNS.map(({ id, re }) => {
    const matches = text.match(re) ?? [];
    return { id, count: matches.length, sample: matches[0]?.slice(0, 120) ?? null };
  }).filter((entry) => entry.count > 0);
  const informational = INFORMATIONAL_PATTERNS.map(({ id, re }) => ({
    id,
    count: (text.match(re) ?? []).length,
  }));
  return { forbidden, informational };
}

/** Installer payload is LZMA-compressed, so the uncompressed inputs are scanned too. */
function collectScanTargets(installer) {
  const targets = [{ role: "installer", file: installer }];
  const hostExe = findHostExecutable();
  if (!hostExe) {
    throw new Error("uncompressed host executable not found; run a full bundle build before scanning");
  }
  targets.push({ role: "host-executable", file: hostExe });
  const distDir = path.join(DESKTOP_ROOT, "dist");
  if (!fs.existsSync(distDir)) {
    throw new Error("frontend dist/ not found; run build:web or a full bundle build before scanning");
  }
  const stack = [distDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else {
        const role = entry.name.toLowerCase().endsWith(".map")
          ? "source-map-file"
          : "frontend-asset";
        targets.push({ role, file: full });
      }
    }
  }
  return targets;
}

function readInstallerExecutionLevel(text) {
  const match = text.match(/requestedExecutionLevel\s+level\s*=\s*"([A-Za-z]+)"/);
  return match ? match[1] : null;
}

/** Look for the generated NSIS script under either default or target-triple output. */
function findNsisScript() {
  const roots = [
    path.join(TAURI_DIR, "target", TARGET_TRIPLE, "release", "nsis"),
    path.join(TAURI_DIR, "target", "release", "nsis"),
  ];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const queue = [root];
    while (queue.length > 0) {
      const current = queue.shift();
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) queue.push(full);
        else if (entry.name.toLowerCase() === "installer.nsi") {
          const text = fs.readFileSync(full, "utf8");
          const define = (name) => {
            const match = text.match(new RegExp(`^!define\\s+${name}\\s+"([^"]*)"`, "mi"));
            return match ? match[1] : null;
          };
          const installMode = define("INSTALLMODE");
          const levels = [...text.matchAll(/RequestExecutionLevel\s+(\w+)/gi)].map((m) => m[1]);
          const effectiveExecutionLevel =
            installMode === "currentUser"
              ? "user"
              : installMode === "perMachine"
                ? "admin"
                : installMode === "both"
                  ? "highest"
                  : null;
          return {
            script: path.relative(DESKTOP_ROOT, full).split("\\").join("/"),
            installMode,
            arch: define("ARCH"),
            mainBinaryName: define("MAINBINARYNAME"),
            bundleId: define("BUNDLEID"),
            executionLevels: levels,
            effectiveExecutionLevel,
          };
        }
      }
    }
  }
  return null;
}

function parseSha256Sums(text) {
  const entries = [];
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    const match = line.match(/^([0-9a-f]{64})  (.+)$/i);
    if (!match) {
      return { ok: false, entries: [], error: `invalid SHA256SUMS line format: ${line.slice(0, 80)}` };
    }
    entries.push({ sha256: match[1].toLowerCase(), file: match[2] });
  }
  if (entries.length === 0) {
    return { ok: false, entries: [], error: "SHA256SUMS file contains no entries" };
  }
  return { ok: true, entries, error: null };
}

/**
 * Standalone fail-closed verification of `bundle-manifest.json` + `SHA256SUMS.txt`
 * against the installer binary on disk.
 */
function verifyManifest(manifestTarget, installerOverride = null) {
  const problems = [];
  if (!manifestTarget || !fs.existsSync(manifestTarget)) {
    return { ok: false, problems: [`manifest target not found: ${manifestTarget}`] };
  }
  const stat = fs.statSync(manifestTarget);
  let manifestPath = null;
  let sumsPath = null;
  let baseDir = null;
  if (stat.isDirectory()) {
    baseDir = manifestTarget;
    manifestPath = path.join(baseDir, "bundle-manifest.json");
    sumsPath = path.join(baseDir, "SHA256SUMS.txt");
  } else if (path.basename(manifestTarget).toLowerCase() === "sha256sums.txt") {
    baseDir = path.dirname(manifestTarget);
    sumsPath = manifestTarget;
    const siblingManifest = path.join(baseDir, "bundle-manifest.json");
    if (fs.existsSync(siblingManifest)) manifestPath = siblingManifest;
  } else {
    baseDir = path.dirname(manifestTarget);
    manifestPath = manifestTarget;
    const siblingSums = path.join(baseDir, "SHA256SUMS.txt");
    if (fs.existsSync(siblingSums)) sumsPath = siblingSums;
  }

  let manifest = null;
  if (manifestPath) {
    if (!fs.existsSync(manifestPath)) {
      problems.push(`bundle-manifest.json not found at ${manifestPath}`);
    } else {
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      } catch (error) {
        problems.push(`failed to parse bundle-manifest.json: ${error.message}`);
      }
    }
  }

  let sumsEntry = null;
  if (sumsPath) {
    if (!fs.existsSync(sumsPath)) {
      problems.push(`SHA256SUMS.txt not found at ${sumsPath}`);
    } else {
      const parsed = parseSha256Sums(fs.readFileSync(sumsPath, "utf8"));
      if (!parsed.ok) {
        problems.push(parsed.error);
      } else {
        const wantedFile = manifest?.installer?.file ?? (installerOverride ? path.basename(installerOverride) : null);
        sumsEntry =
          (wantedFile ? parsed.entries.find((entry) => entry.file === wantedFile) : null) ??
          (parsed.entries.length === 1 ? parsed.entries[0] : null);
        if (!sumsEntry) {
          problems.push(`no matching entry in SHA256SUMS.txt for ${wantedFile ?? "(unknown installer)"}`);
        }
      }
    }
  }

  if (manifest) {
    if (manifest.schema !== "personal-hq-bundle/v1") {
      problems.push(`unexpected manifest schema: ${JSON.stringify(manifest.schema)}`);
    }
    if (manifest.installMode !== "currentUser") {
      problems.push(`manifest installMode must be currentUser, got ${JSON.stringify(manifest.installMode)}`);
    }
    if (manifest.installerExecutionLevel !== "asInvoker") {
      problems.push(
        `manifest installerExecutionLevel must be asInvoker, got ${JSON.stringify(manifest.installerExecutionLevel)}`,
      );
    }
    if (manifest.scan?.passed !== true || (manifest.scan?.forbidden?.length ?? 0) > 0) {
      problems.push("manifest records a failed artifact scan");
    }
    if (!/^[0-9a-f]{64}$/i.test(String(manifest.installer?.sha256 ?? ""))) {
      problems.push("manifest installer.sha256 is missing or invalid");
    }
    if (!Number.isInteger(manifest.installer?.sizeBytes) || manifest.installer.sizeBytes <= 0) {
      problems.push("manifest installer.sizeBytes is missing or invalid");
    }
    if (
      !manifest.installer?.file ||
      typeof manifest.installer.file !== "string" ||
      /[\\/]/.test(manifest.installer.file)
    ) {
      problems.push("manifest installer.file must be a non-empty filename without path separators");
    }
  }

  if (manifest && sumsEntry) {
    if (manifest.installer?.sha256?.toLowerCase() !== sumsEntry.sha256) {
      problems.push("SHA256SUMS.txt hash does not match bundle-manifest.json installer.sha256");
    }
    if (manifest.installer?.file !== sumsEntry.file) {
      problems.push("SHA256SUMS.txt filename does not match bundle-manifest.json installer.file");
    }
  }

  const expectedFile = manifest?.installer?.file ?? sumsEntry?.file ?? null;
  const expectedSha256 = (manifest?.installer?.sha256 ?? sumsEntry?.sha256 ?? "").toLowerCase() || null;
  const expectedSizeBytes = manifest?.installer?.sizeBytes ?? null;

  let installerPath = installerOverride;
  if (!installerPath && expectedFile) {
    const localCandidate = path.join(baseDir, expectedFile);
    if (fs.existsSync(localCandidate)) installerPath = localCandidate;
    else {
      const discovered = findInstaller();
      if (discovered && path.basename(discovered) === expectedFile) installerPath = discovered;
    }
  }

  let actualSha256 = null;
  let actualSizeBytes = null;
  if (!installerPath || !fs.existsSync(installerPath)) {
    problems.push(`installer file not found for verification: ${installerPath ?? expectedFile ?? "(unspecified)"}`);
  } else {
    const buffer = fs.readFileSync(installerPath);
    actualSha256 = createHash("sha256").update(buffer).digest("hex");
    actualSizeBytes = buffer.byteLength;
    if (expectedSha256 && actualSha256 !== expectedSha256) {
      problems.push(`installer SHA256 mismatch: expected ${expectedSha256}, got ${actualSha256}`);
    }
    if (expectedSizeBytes !== null && actualSizeBytes !== expectedSizeBytes) {
      problems.push(`installer size mismatch: expected ${expectedSizeBytes} bytes, got ${actualSizeBytes} bytes`);
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    manifestPath,
    sumsPath,
    installer: installerPath ?? null,
    expectedFile,
    expectedSha256,
    actualSha256,
    expectedSizeBytes,
    actualSizeBytes,
  };
}

function isMainModule() {
  return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

export { assertBundleConfig, parseSha256Sums, readInstallerExecutionLevel, scanArtifact, verifyManifest };

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`usage error: ${error.message}`);
    process.exit(EXIT_USAGE);
  }
  if (options.help) {
    console.log(
      "usage: node scripts/package-win.mjs [--out <dir>] [--skip-build] [--installer <file>] " +
        "[--scan-file <file>] [--verify-manifest <dir|manifest|SHA256SUMS.txt>]",
    );
    process.exit(EXIT_OK);
  }
  if (options.verifyManifest) {
    const verification = verifyManifest(options.verifyManifest, options.installer);
    console.log(JSON.stringify(verification, null, 2));
    process.exit(verification.ok ? EXIT_OK : EXIT_SCAN_FAILED);
  }
  if (process.platform !== "win32" || process.arch !== "x64") {
    console.error(
      `M2-06 only builds and scans the Windows x64 NSIS target; current host is ${process.platform}-${process.arch}`,
    );
    process.exit(EXIT_USAGE);
  }

  const conf = readTauriConf();
  const configProblems = assertBundleConfig(conf);
  if (configProblems.length > 0) {
    console.error("bundle configuration is not the expected unsigned-dev NSIS user-level setup:");
    for (const problem of configProblems) console.error(`  - ${problem}`);
    process.exit(EXIT_USAGE);
  }

  if (options.scanFile) {
    if (!fs.existsSync(options.scanFile)) {
      console.error(`scan target not found: ${options.scanFile}`);
      process.exit(EXIT_USAGE);
    }
    const result = scanArtifact(fs.readFileSync(options.scanFile));
    console.log(JSON.stringify({ file: options.scanFile, ...result }, null, 2));
    process.exit(result.forbidden.length > 0 ? EXIT_SCAN_FAILED : EXIT_OK);
  }

  fs.mkdirSync(options.out, { recursive: true });
  const buildLog = path.join(options.out, "tauri-build.log");

  if (!options.skipBuild && !options.installer) {
    const status = runBuild(buildLog);
    if (status !== 0) {
      console.error(`tauri build --bundles nsis failed with exit code ${status}; see ${buildLog}`);
      process.exit(EXIT_BUILD_FAILED);
    }
  }

  const installer = options.installer ?? findInstaller();
  if (!installer || !fs.existsSync(installer)) {
    console.error("no NSIS installer found; run without --skip-build first");
    process.exit(EXIT_BUILD_FAILED);
  }

  const buffer = fs.readFileSync(installer);
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  const size = buffer.byteLength;
  const name = path.basename(installer);
  const executionLevel = readInstallerExecutionLevel(buffer.toString("latin1"));
  const nsisScript = findNsisScript();

  const scanTargets = collectScanTargets(installer);
  const findings = [];
  const informational = [];
  const scannedTargets = [];
  for (const target of scanTargets) {
    const data = fs.readFileSync(target.file);
    const result = scanArtifact(data);
    if (/\.map$/i.test(target.file)) {
      result.forbidden.push({ id: "external-source-map-file", count: 1, sample: path.basename(target.file) });
    }
    scannedTargets.push({
      role: target.role,
      file: path.basename(target.file),
      sizeBytes: data.byteLength,
    });
    for (const finding of result.forbidden) {
      findings.push({ ...finding, role: target.role, file: path.basename(target.file) });
    }
    for (const entry of result.informational) {
      if (entry.count > 0) {
        informational.push({ ...entry, role: target.role, file: path.basename(target.file) });
      }
    }
  }
  const scan = { forbidden: findings, informational, targets: scanTargets.length };

  const manifest = {
    schema: "personal-hq-bundle/v1",
    milestone: "M2-06",
    product: conf.productName,
    version: conf.version,
    target: "windows-x86_64-nsis",
    signing: "unsigned-dev",
    installMode: conf.bundle.windows.nsis.installMode,
    updaterArtifacts: false,
    installer: { file: name, sizeBytes: size, sha256 },
    installerExecutionLevel: executionLevel,
    nsis: nsisScript
      ? {
          script: nsisScript.script,
          installMode: nsisScript.installMode,
          arch: nsisScript.arch,
          mainBinaryName: nsisScript.mainBinaryName,
          bundleId: nsisScript.bundleId,
          executionLevels: nsisScript.executionLevels,
          effectiveExecutionLevel: nsisScript.effectiveExecutionLevel,
          note: "the Tauri NSIS template retains mutually exclusive perMachine/both branches; only the branch selected by INSTALLMODE is compiled",
        }
      : { script: null, executionLevels: [] },
    scan: {
      passed: findings.length === 0,
      scannedTargets,
      note: "the NSIS payload is LZMA-compressed, so the uncompressed host executable and frontend assets are scanned as well",
      forbidden: findings,
      informational,
    },
  };

  const manifestPath = path.join(options.out, "bundle-manifest.json");
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const sumsPath = path.join(options.out, "SHA256SUMS.txt");
  const sumsContent = `${sha256}  ${name}\n`;
  fs.writeFileSync(sumsPath, sumsContent, "utf8");
  const writtenSum = fs.readFileSync(sumsPath, "utf8");
  if (writtenSum !== sumsContent || !/^[0-9a-f]{64}  /i.test(writtenSum)) {
    console.error("failed to verify SHA256SUMS.txt after writing");
    process.exit(EXIT_USAGE);
  }

  console.log(`installer: ${installer}`);
  console.log(`size:      ${size} bytes`);
  console.log(`sha256:    ${sha256}`);
  console.log(`manifest:  ${manifestPath}`);
  console.log(`sha256sum: ${sumsPath}`);
  console.log(`scanned:   ${scanTargets.length} artifact(s)`);
  console.log(`installer execution level: ${executionLevel ?? "(not found)"}`);
  if (nsisScript) {
    console.log(`nsis script levels: ${nsisScript.executionLevels.join(", ") || "(none found)"}`);
    console.log(`nsis effective execution level: ${nsisScript.effectiveExecutionLevel ?? "(unknown)"}`);
  } else {
    console.error("fail-closed: generated NSIS installer.nsi script was not found");
    process.exit(EXIT_SCAN_FAILED);
  }

  if (executionLevel !== "asInvoker") {
    console.error(
      `installer execution level must be exactly asInvoker (got ${executionLevel ?? "(not found)"}); user-level install is required`,
    );
    process.exit(EXIT_SCAN_FAILED);
  }
  if (nsisScript.installMode !== "currentUser" || nsisScript.effectiveExecutionLevel !== "user") {
    console.error(
      `generated NSIS script is not currentUser/user (installMode=${nsisScript.installMode}, effective=${nsisScript.effectiveExecutionLevel})`,
    );
    process.exit(EXIT_SCAN_FAILED);
  }
  if (nsisScript.arch !== "x64" || nsisScript.bundleId !== conf.identifier) {
    console.error(
      `generated NSIS script target mismatch (arch=${nsisScript.arch}, bundleId=${nsisScript.bundleId})`,
    );
    process.exit(EXIT_SCAN_FAILED);
  }
  if (scanTargets.length < 3) {
    console.error(`artifact scan FAILED: expected installer + host + frontend assets, got ${scanTargets.length} target(s)`);
    process.exit(EXIT_SCAN_FAILED);
  }

  if (scan.forbidden.length > 0) {
    console.error("artifact scan FAILED (fail-closed):");
    for (const finding of scan.forbidden) {
      console.error(
        `  - ${finding.role}/${finding.file} ${finding.id}: ${finding.count} match(es), sample=${finding.sample}`,
      );
    }
    process.exit(EXIT_SCAN_FAILED);
  }

  console.log("artifact scan passed: no absolute host paths, credential literals or UAC admin level");
  process.exit(EXIT_OK);
}

if (isMainModule()) main();
