/**
 * M2-06 unattended acceptance for the NSIS `unsigned-dev` installer.
 *
 * It is written to be re-run **inside an isolated Windows environment** (Windows
 * Sandbox or an equivalent VM). It never enables Windows features, never creates
 * user accounts, never writes machine scope and never captures the screen or
 * injects input.
 *
 * Default behaviour is fail-closed, and it never degrades into an install on the
 * real host. The script refuses with exit code 3 and reports "未验证" unless ALL
 * of the following hold:
 *   - operator acknowledgement: `--allow-isolated-host` plus
 *     `PERSONAL_HQ_M2_06_ISOLATED_HOST=1`;
 *   - positive isolation evidence: the current account is the Windows Sandbox
 *     account (`WDAGUtilityAccount`), or `--isolation-evidence <file>` points to a
 *     file containing the marker `personal-hq-m2-06-isolated` that was created
 *     inside the isolated environment.
 * On refusal nothing is installed, started or uninstalled; when `--out` is given
 * a `status: "not-verified"` report is written.
 *
 * Steps (each one recorded in the JSON report):
 *   1. preflight  - installer sha256/size, isolation signal, baseline process snapshot
 *   2. install    - `installer /S /D=<dir>` (silent, current user), watching the
 *                   installer process tree for console windows and `consent.exe`
 *   3. app run    - launch the installed GUI host (isolated environment only)
 *                   and confirm it is running; the harness force-cleans it with
 *                   `taskkill /F /T` (the tray Quit path is covered by Rust tests,
 *                   not by this process-level harness)
 *   4. daemon     - start a supplied hidden daemon command (synthetic helper or
 *                   real SF daemon), optionally run a hidden stop command, then
 *                   verify its process tree was cleaned up
 *   5. uninstall  - silent uninstall with `/DELETEAPPDATA`, then residual
 *                   process / file / appdata / registry inventory
 *
 * Console-flash attribution: a console process (`cmd.exe`, `powershell.exe`,
 * `pwsh.exe`, `conhost.exe`) counts as a finding only when its parent chain runs
 * through a process under test. Console processes created by this harness's own
 * hidden introspection (`tasklist`, `powershell`, `reg`) are ignored; anything
 * else is recorded as an unattributed sample and fails the verdict.
 *
 * Usage:
 *   PERSONAL_HQ_M2_06_ISOLATED_HOST=1 node scripts/package-win-acceptance.mjs \
 *     --allow-isolated-host \
 *     --installer <path-to-setup.exe> \
 *     [--expected-sha256 <64-hex>] [--sha256-sums <SHA256SUMS.txt>] \
 *     [--isolation-evidence <file>] \
 *     [--install-dir <dir>] [--app-exe <file>] [--app-env KEY=VALUE]... \
 *     [--daemon-cmd <exe> [args...]] [--daemon-stop-grace-ms 5000] \
 *     [--daemon-expected-exe <path>] [--daemon-identify <cmdline-substring>] \
 *     [--daemon-stop-mode sigterm|taskkill] \
 *     [--daemon-stop-cmd <exe> [args...]] \
 *     [--app-run-ms 8000] [--timeout-ms 180000] [--poll-ms 100] \
 *     [--out <report.json>] [--skip-uninstall] [--no-uninstall-delete-appdata]
 *
 * Exit codes:
 *   0 = every acceptance verdict passed
 *   1 = at least one verdict failed (report still written)
 *   2 = usage / environment error
 *   3 = refused: not an acknowledged isolated environment (nothing was executed)
 */

import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(SCRIPT_DIR, "..");
const TAURI_CONF = path.join(DESKTOP_ROOT, "src-tauri", "tauri.conf.json");

const EXIT_OK = 0;
const EXIT_VERDICT_FAILED = 1;
const EXIT_USAGE = 2;
const EXIT_REFUSED = 3;

const CONSOLE_PROCESS_NAMES = new Set(["cmd.exe", "powershell.exe", "pwsh.exe", "conhost.exe"]);
const UAC_PROCESS_NAMES = new Set(["consent.exe"]);
const MAX_SAMPLES = 20;
const DEFAULT_APP_EXE = "personal-hq-desktop.exe";

/** Marker that must be present in an operator-provided isolation evidence file. */
const ISOLATION_MARKER = "personal-hq-m2-06-isolated";

/**
 * Positive isolation evidence. Without it the script refuses to install anything,
 * so it can never degrade into an install on the real host.
 */
function detectIsolation(evidenceFile) {
  const username = os.userInfo().username;
  const signals = [];
  if (/WDAGUtilityAccount/i.test(username)) signals.push("windows-sandbox-account");
  if (evidenceFile && fs.existsSync(evidenceFile)) {
    try {
      if (fs.readFileSync(evidenceFile, "utf8").includes(ISOLATION_MARKER)) {
        signals.push(`evidence-file:${path.basename(evidenceFile)}`);
      }
    } catch {
      // unreadable evidence file counts as no evidence
    }
  }
  return { username, evidenceFile: evidenceFile ?? null, signals, isolated: signals.length > 0 };
}

function parseArgs(argv) {
  const options = {
    allowIsolatedHost: false,
    installer: null,
    expectedSha256: null,
    sha256Sums: null,
    installDir: null,
    appExe: null,
    appEnv: [],
    daemonCmd: null,
    daemonExpectedExe: null,
    daemonIdentify: null,
    daemonStopGraceMs: 5000,
    daemonStopMode: "sigterm",
    daemonStopCmd: null,
    appRunMs: 8000,
    timeoutMs: 180000,
    pollMs: 100,
    out: null,
    skipUninstall: false,
    isolationEvidence: null,
    deleteAppData: true,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === "--allow-isolated-host") options.allowIsolatedHost = true;
    else if (arg === "--isolation-evidence") options.isolationEvidence = path.resolve(next() ?? "");
    else if (arg === "--installer") options.installer = path.resolve(next() ?? "");
    else if (arg === "--expected-sha256") options.expectedSha256 = String(next() ?? "").trim().toLowerCase();
    else if (arg === "--sha256-sums") options.sha256Sums = path.resolve(next() ?? "");
    else if (arg === "--install-dir") options.installDir = path.resolve(next() ?? "");
    else if (arg === "--app-exe") options.appExe = path.resolve(next() ?? "");
    else if (arg === "--app-env") options.appEnv.push(next() ?? "");
    else if (arg === "--daemon-cmd") {
      const command = [];
      while (i + 1 < argv.length && !argv[i + 1].startsWith("--")) command.push(argv[++i]);
      if (command.length === 0) throw new Error("--daemon-cmd requires at least an executable");
      options.daemonCmd = command;
    } else if (arg === "--daemon-stop-cmd") {
      const command = [];
      while (i + 1 < argv.length && !argv[i + 1].startsWith("--")) command.push(argv[++i]);
      if (command.length === 0) throw new Error("--daemon-stop-cmd requires at least an executable");
      options.daemonStopCmd = command;
    } else if (arg === "--daemon-stop-grace-ms") {
      options.daemonStopGraceMs = Number(next());
    } else if (arg === "--daemon-expected-exe") {
      options.daemonExpectedExe = path.resolve(next() ?? "");
    } else if (arg === "--daemon-identify") {
      options.daemonIdentify = next() ?? "";
    } else if (arg === "--daemon-stop-mode") {
      const mode = next();
      if (mode !== "sigterm" && mode !== "taskkill") {
        throw new Error("--daemon-stop-mode must be sigterm or taskkill");
      }
      options.daemonStopMode = mode;
    } else if (arg === "--app-run-ms") options.appRunMs = Number(next());
    else if (arg === "--timeout-ms") options.timeoutMs = Number(next());
    else if (arg === "--poll-ms") options.pollMs = Number(next());
    else if (arg === "--out") options.out = path.resolve(next() ?? "");
    else if (arg === "--skip-uninstall") options.skipUninstall = true;
    else if (arg === "--no-uninstall-delete-appdata") options.deleteAppData = false;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  for (const key of ["daemonStopGraceMs", "appRunMs", "timeoutMs", "pollMs"]) {
    if (!Number.isFinite(options[key]) || options[key] < 1) {
      throw new Error(`${key} must be a positive number`);
    }
  }
  return options;
}

function runHidden(command, args, extra = {}) {
  return spawnSync(command, args, {
    windowsHide: true,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 30000,
    ...extra,
  });
}

/** Fast name-only process snapshot (`tasklist`); no console window is created. */
function listProcessNames() {
  const result = runHidden("tasklist.exe", ["/FO", "CSV", "/NH"]);
  if (result.status !== 0) return null;
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.split('","')[0]?.replace(/^"/, "")?.trim())
    .filter(Boolean)
    .map((name) => name.toLowerCase());
}

/**
 * Detailed snapshot (pid/ppid/name/path/cmdline) for attribution and residual
 * checks. CommandLine is used only for matching and is never written to reports.
 */
function listProcessDetails() {
  const script =
    "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress";
  const result = runHidden("powershell.exe", [
    "-NoProfile",
    "-NonInteractive",
    "-WindowStyle",
    "Hidden",
    "-Command",
    script,
  ]);
  if (result.status !== 0 || !result.stdout.trim()) return [];
  try {
    const parsed = JSON.parse(result.stdout);
    return (Array.isArray(parsed) ? parsed : [parsed]).map((p) => ({
      pid: p.ProcessId,
      ppid: p.ParentProcessId,
      name: String(p.Name ?? "").toLowerCase(),
      path: p.ExecutablePath ?? null,
      commandLine: p.CommandLine ?? "",
    }));
  } catch {
    return [];
  }
}

function descendantsOf(details, rootPid) {
  const byParent = new Map();
  for (const proc of details) {
    if (!byParent.has(proc.ppid)) byParent.set(proc.ppid, []);
    byParent.get(proc.ppid).push(proc);
  }
  const out = [];
  const queue = [rootPid];
  while (queue.length > 0) {
    const pid = queue.shift();
    for (const child of byParent.get(pid) ?? []) {
      out.push(child);
      queue.push(child.pid);
    }
  }
  return out;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs, pollMs, watcher = null) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (watcher) watcher.poll();
    const value = predicate();
    if (value) return value;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await delay(Math.min(pollMs, remaining));
  }
  if (watcher) watcher.poll();
  return null;
}

async function waitWithPolling(durationMs, pollMs, watcher = null) {
  const deadline = Date.now() + durationMs;
  if (watcher) watcher.poll();
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await delay(Math.min(pollMs, remaining));
    if (watcher) watcher.poll();
  }
}

function registryQuery(key) {
  const result = runHidden("reg.exe", ["query", key, "/s"]);
  return { status: result.status ?? -1, text: result.stdout ?? "" };
}

function registryResidual(productName, identifier) {
  const keys = [
    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run",
  ];
  const namePattern = new RegExp(productName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  const residual = [];
  for (const key of keys) {
    const { status, text } = registryQuery(key);
    if (status !== 0) continue;
    let currentKey = null;
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (/^HKEY_/i.test(trimmed)) currentKey = trimmed;
      if (!currentKey) continue;
      if (namePattern.test(trimmed) || (identifier && trimmed.includes(identifier))) {
        residual.push({ key: currentKey, line: trimmed.slice(0, 200) });
      }
    }
  }
  return residual;
}

function listFilesRecursive(dir, limit = 500) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length > 0 && out.length < limit) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else out.push(full);
    }
  }
  return out;
}

function pathStartsWith(candidate, base) {
  if (!candidate || !base) return false;
  const resolvedBase = path.resolve(base);
  const root = path.parse(resolvedBase).root;
  const normalizedBase = resolvedBase.toLowerCase().replace(/[\\/]+$/, "");
  if (!normalizedBase || normalizedBase === root.toLowerCase().replace(/[\\/]+$/, "")) return false;
  const normalizedCandidate = path.resolve(candidate).toLowerCase().replace(/[\\/]+$/, "");
  return normalizedCandidate === normalizedBase || normalizedCandidate.startsWith(`${normalizedBase}${path.sep}`);
}

function isStrictSubdir(candidate, base) {
  if (!pathStartsWith(candidate, base)) return false;
  const normalizedBase = path.resolve(base).toLowerCase().replace(/[\\/]+$/, "");
  const normalizedCandidate = path.resolve(candidate).toLowerCase().replace(/[\\/]+$/, "");
  return normalizedCandidate !== normalizedBase;
}

/**
 * NSIS official `/D=` specification: `/D=` must be the last argument and must
 * NOT contain quotes, even when the target path contains spaces.
 */
function buildNsisInstallArgs(installDir) {
  const normalized = path.resolve(installDir).replace(/[\\/]+$/, "");
  if (!normalized || /["\r\n]/.test(normalized)) {
    throw new Error(`invalid NSIS install directory (quotes/newlines forbidden): ${installDir}`);
  }
  return ["/S", `/D=${normalized}`];
}

function resolveExpectedSha256(installerPath, expectedSha256, sha256SumsPath) {
  let expected = null;
  if (expectedSha256) {
    if (!/^[0-9a-f]{64}$/i.test(expectedSha256)) {
      throw new Error(`--expected-sha256 must be a 64-character hex SHA256 digest, got: ${expectedSha256}`);
    }
    expected = expectedSha256.toLowerCase();
  }
  if (sha256SumsPath) {
    if (!fs.existsSync(sha256SumsPath)) {
      throw new Error(`--sha256-sums file not found: ${sha256SumsPath}`);
    }
    const text = fs.readFileSync(sha256SumsPath, "utf8");
    const entries = [];
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trimEnd();
      if (!line.trim()) continue;
      const match = line.match(/^([0-9a-f]{64})  (.+)$/i);
      if (!match) throw new Error(`invalid SHA256SUMS line in ${sha256SumsPath}: ${line.slice(0, 80)}`);
      entries.push({ sha256: match[1].toLowerCase(), file: match[2] });
    }
    if (entries.length === 0) throw new Error(`no entries in ${sha256SumsPath}`);
    const installerName = path.basename(installerPath);
    const matched =
      entries.find((entry) => entry.file === installerName) ?? (entries.length === 1 ? entries[0] : null);
    if (!matched) {
      throw new Error(`no entry matching ${installerName} in ${sha256SumsPath}`);
    }
    if (expected && expected !== matched.sha256) {
      throw new Error(`--expected-sha256 (${expected}) conflicts with ${sha256SumsPath} (${matched.sha256})`);
    }
    expected = matched.sha256;
  }
  return expected;
}

function spawnHidden(command, args, env, extraOptions = {}) {
  return spawn(command, args, {
    windowsHide: true,
    stdio: "ignore",
    detached: true,
    env: { ...process.env, ...env },
    ...extraOptions,
  });
}

function killTree(pid) {
  runHidden("taskkill.exe", ["/F", "/T", "/PID", String(pid)]);
}

/**
 * Wait for an already-spawned child without blocking the Node event loop.
 * `watcher.poll()` keeps sampling while the promise is pending.
 */
function waitForChildExit(child, timeoutMs, pollMs, watcher) {
  return new Promise((resolve) => {
    let settled = false;
    let pollTimer = null;
    let timeoutTimer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (pollTimer) clearInterval(pollTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      resolve(result);
    };
    child.once("error", (error) =>
      finish({ exitCode: null, timedOut: false, spawnError: error.code ?? error.message }),
    );
    child.once("exit", (code, signal) => finish({ exitCode: code, signal: signal ?? null, timedOut: false }));
    if (watcher) watcher.poll();
    pollTimer = setInterval(() => {
      if (watcher) watcher.poll();
    }, pollMs);
    timeoutTimer = setTimeout(() => {
      if (settled) return;
      finish({ exitCode: null, timedOut: true, signal: null });
    }, timeoutMs);
  });
}

/** Console-flash / UAC watcher shared by every step. */
function createWatcher(deps = {}) {
  const listNames = deps.listNames ?? listProcessNames;
  const listDetails = deps.listDetails ?? listProcessDetails;
  const harnessPid = deps.harnessPid ?? process.pid;
  const testedRoots = new Set();
  const baselineDetails = listDetails();
  const baselinePids = new Set(baselineDetails.map((proc) => proc.pid));
  const seenFlashes = new Set();
  const seenUnattributed = new Set();
  const seenUac = new Set();
  const state = {
    flashes: [],
    unattributed: [],
    uacProcesses: [],
    detailsUnavailable: baselineDetails.length === 0,
    pollCount: 0,
  };

  function classify(details) {
    if (details.length === 0) {
      state.detailsUnavailable = true;
      return;
    }
    const byPid = new Map(details.map((proc) => [proc.pid, proc]));
    for (const proc of details) {
      if (UAC_PROCESS_NAMES.has(proc.name)) {
        if (!seenUac.has(proc.pid) && state.uacProcesses.length < MAX_SAMPLES) {
          seenUac.add(proc.pid);
          state.uacProcesses.push({ pid: proc.pid, name: proc.name, path: proc.path });
        }
        continue;
      }
      if (!CONSOLE_PROCESS_NAMES.has(proc.name)) continue;
      let pid = proc.ppid;
      let viaTested = false;
      let viaHarness = false;
      const seen = new Set();
      while (pid && !seen.has(pid)) {
        seen.add(pid);
        if (testedRoots.has(pid)) viaTested = true;
        if (pid === harnessPid) {
          viaHarness = true;
          break;
        }
        const parent = byPid.get(pid);
        if (!parent) break;
        pid = parent.ppid;
      }
      const sample = { pid: proc.pid, name: proc.name, ppid: proc.ppid, path: proc.path };
      if (viaTested) {
        if (!seenFlashes.has(proc.pid) && state.flashes.length < MAX_SAMPLES) {
          seenFlashes.add(proc.pid);
          state.flashes.push({ ...sample, attribution: "tested-tree" });
        }
      } else if (viaHarness || baselinePids.has(proc.pid)) {
        // harness introspection or a process that already existed before the run
      } else if (!seenUnattributed.has(proc.pid) && state.unattributed.length < MAX_SAMPLES) {
        seenUnattributed.add(proc.pid);
        state.unattributed.push({ ...sample, attribution: "unattributed" });
      }
    }
  }

  return {
    state,
    registerRoot(pid) {
      if (Number.isInteger(pid) && pid > 0) testedRoots.add(pid);
    },
    poll() {
      state.pollCount += 1;
      const names = listNames();
      if (names === null) {
        state.detailsUnavailable = true;
        return;
      }
      const interesting = names.some(
        (name) => CONSOLE_PROCESS_NAMES.has(name) || UAC_PROCESS_NAMES.has(name),
      );
      if (!interesting) return;
      classify(listDetails());
    },
  };
}

function summariseProcess(proc) {
  return { pid: proc.pid, name: proc.name, path: proc.path };
}

/**
 * Stop a tested process tree. With `sigterm`, first send a non-forced
 * `taskkill /PID` and wait; if anything is left after the grace period, fall
 * back to `/F /T` and record that fallback explicitly.
 */
async function stopProcessTree(rootPid, trackedPids, options, watcher) {
  const wanted = new Set([rootPid, ...trackedPids]);
  const alive = () => {
    const details = listProcessDetails();
    const descendantIds = new Set(descendantsOf(details, rootPid).map((proc) => proc.pid));
    return details.filter((proc) => wanted.has(proc.pid) || descendantIds.has(proc.pid));
  };
  let gracefulAttempted = false;
  let gracefulSucceeded = false;
  let forcedFallbackUsed = false;
  if (options.daemonStopMode === "sigterm") {
    gracefulAttempted = true;
    runHidden("taskkill.exe", ["/PID", String(rootPid)]);
    const deadline = Date.now() + options.daemonStopGraceMs;
    while (Date.now() < deadline) {
      if (watcher) watcher.poll();
      if (alive().length === 0) {
        gracefulSucceeded = true;
        break;
      }
      await delay(options.pollMs);
    }
  }
  if (alive().length > 0) {
    forcedFallbackUsed = true;
    for (const pid of wanted) killTree(pid);
  }
  const cleared = await waitFor(() => (alive().length === 0 ? [] : null), 5000, options.pollMs, watcher);
  const residual = cleared ? [] : alive();
  if (watcher) watcher.poll();
  return { gracefulAttempted, gracefulSucceeded, forcedFallbackUsed, residual };
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`usage error: ${error.message}`);
    process.exit(EXIT_USAGE);
  }
  if (options.help) {
    console.log(
      "usage: PERSONAL_HQ_M2_06_ISOLATED_HOST=1 node scripts/package-win-acceptance.mjs " +
        "--allow-isolated-host --installer <setup.exe> [--isolation-evidence <file>] [...]",
    );
    process.exit(EXIT_OK);
  }

  const isolationAck = process.env.PERSONAL_HQ_M2_06_ISOLATED_HOST === "1";
  const isolation = detectIsolation(options.isolationEvidence);
  const writeNotVerified = (reason) => {
    if (!options.out) return;
    fs.mkdirSync(path.dirname(options.out), { recursive: true });
    fs.writeFileSync(
      options.out,
      `${JSON.stringify(
        {
          schema: "personal-hq-m2-06-acceptance/v1",
          milestone: "M2-06",
          status: "not-verified",
          reason,
          generatedAt: new Date().toISOString(),
          environment: {
            hostname: os.hostname(),
            username: isolation.username,
            isolationSignals: isolation.signals,
            evidenceFile: isolation.evidenceFile,
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
  };

  if (!options.allowIsolatedHost || !isolationAck) {
    console.error(
      "REFUSED (未验证): this script installs/uninstalls software. It only runs in an acknowledged isolated " +
        "environment (--allow-isolated-host plus PERSONAL_HQ_M2_06_ISOLATED_HOST=1). Nothing was executed.",
    );
    writeNotVerified("operator acknowledgement missing");
    process.exit(EXIT_REFUSED);
  }
  if (!isolation.isolated) {
    console.error(
      "REFUSED (未验证): no positive isolation evidence on this host " +
        `(username=${isolation.username}, signals=${JSON.stringify(isolation.signals)}). ` +
        "Clean-environment acceptance stays UNVERIFIED; nothing was installed, started or uninstalled.",
    );
    writeNotVerified("no positive isolation evidence (Windows Sandbox account or --isolation-evidence file)");
    process.exit(EXIT_REFUSED);
  }
  if (!options.installer || !fs.existsSync(options.installer)) {
    console.error("usage error: --installer <existing setup.exe> is required");
    process.exit(EXIT_USAGE);
  }

  const conf = JSON.parse(fs.readFileSync(TAURI_CONF, "utf8"));
  const productName = conf.productName;
  const identifier = conf.identifier;
  const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  const globalAppData = process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
  const installDir = options.installDir ?? path.join(localAppData, productName);
  const appExe = options.appExe ?? path.join(installDir, DEFAULT_APP_EXE);
  if (!isStrictSubdir(installDir, localAppData)) {
    console.error(`usage error: --install-dir must be a subdirectory under LOCALAPPDATA (${localAppData})`);
    process.exit(EXIT_USAGE);
  }
  let nsisInstallArgs;
  try {
    nsisInstallArgs = buildNsisInstallArgs(installDir);
  } catch (error) {
    console.error(`usage error: ${error.message}`);
    process.exit(EXIT_USAGE);
  }
  let expectedSha256 = null;
  try {
    expectedSha256 = resolveExpectedSha256(options.installer, options.expectedSha256, options.sha256Sums);
  } catch (error) {
    console.error(`usage error: ${error.message}`);
    process.exit(EXIT_USAGE);
  }
  if (fs.existsSync(installDir)) {
    console.error(`usage error: target install dir already exists (refusing to clobber): ${installDir}`);
    process.exit(EXIT_USAGE);
  }
  const installerBuffer = fs.readFileSync(options.installer);
  const actualSha256 = createHash("sha256").update(installerBuffer).digest("hex");
  const sha256Verified = expectedSha256 ? actualSha256 === expectedSha256 : null;
  const watcher = createWatcher();
  const appDataDirs = [path.join(localAppData, identifier), path.join(globalAppData, identifier)];

  const report = {
    schema: "personal-hq-m2-06-acceptance/v1",
    milestone: "M2-06",
    generatedAt: new Date().toISOString(),
    installer: {
      file: path.basename(options.installer),
      sizeBytes: installerBuffer.byteLength,
      sha256: actualSha256,
      expectedSha256,
      sha256Verified,
    },
    environment: {
      hostname: os.hostname(),
      username: isolation.username,
      isolationAck: true,
      isolationSignals: isolation.signals,
      isolationEvidenceFile: isolation.evidenceFile,
      platform: `${process.platform}-${process.arch}`,
    },
    settings: {
      installDir,
      appExe,
      appRunMs: options.appRunMs,
      timeoutMs: options.timeoutMs,
      pollMs: options.pollMs,
      skipUninstall: options.skipUninstall,
      deleteAppData: options.deleteAppData,
      daemonStopMode: options.daemonStopMode,
      daemonExpectedExe: options.daemonExpectedExe,
    },
    install: { attempted: false },
    consoleFlash: { observed: false, samples: [], unattributed: [], detailsUnavailable: false, pollCount: 0 },
    uac: { promptObserved: false, evidence: [], consentProcesses: [] },
    appRun: { status: "skipped", launched: false },
    daemon: { status: "skipped", reason: "no --daemon-cmd provided" },
    uninstall: { attempted: false, skipped: options.skipUninstall },
    verdict: {},
  };

  if (sha256Verified === false) {
    report.install = {
      attempted: false,
      reason: `installer SHA256 mismatch (expected ${expectedSha256}, got ${actualSha256})`,
    };
    report.verdict = {
      installerIntegrity: false,
      installSucceeded: false,
      userScopeInstall: isStrictSubdir(installDir, localAppData),
      noUacPrompt: null,
      noConsoleFlash: null,
      appRunClean: false,
      daemonSilent: null,
      uninstallClean: options.skipUninstall ? null : false,
      allPassed: false,
    };
    const outPath = options.out ?? path.join(process.cwd(), "m2-06-acceptance-report.json");
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.error(
      `FAIL-CLOSED: installer SHA256 mismatch (expected ${expectedSha256}, got ${actualSha256}); refusing to execute installer.`,
    );
    console.log(`report: ${outPath}`);
    process.exit(EXIT_VERDICT_FAILED);
  }

  // ---- 1. install ---------------------------------------------------------
  report.install.attempted = true;
  const installerText = installerBuffer.toString("latin1");
  if (/requestedExecutionLevel\s+level\s*=\s*"requireAdministrator"/.test(installerText)) {
    report.uac.evidence.push("installer manifest requests requireAdministrator");
  }
  if (/requestedExecutionLevel\s+level\s*=\s*"highestAvailable"/.test(installerText)) {
    report.uac.evidence.push("installer manifest requests highestAvailable");
  }

  // NSIS requires /D= to be the final argument with NO quotes (even with spaces).
  const installChild = spawnHidden(options.installer, nsisInstallArgs, {}, { windowsVerbatimArguments: true });
  watcher.registerRoot(installChild.pid);
  const installResult = await waitForChildExit(installChild, options.timeoutMs, options.pollMs, watcher);
  if (installResult.timedOut) killTree(installChild.pid);
  await waitWithPolling(500, options.pollMs, watcher);
  report.install.exitCode = installResult.exitCode;
  report.install.timedOut = installResult.timedOut;
  if (installResult.spawnError) report.install.spawnError = installResult.spawnError;
  report.install.installDir = installDir;
  report.install.files = listFilesRecursive(installDir).map((file) => path.relative(installDir, file));
  report.install.appExePresent = fs.existsSync(appExe);
  const uninstallerCandidates = [
    path.join(installDir, "uninstall.exe"),
    path.join(installDir, `Uninstall ${productName}.exe`),
  ];
  report.install.uninstallerCandidates = uninstallerCandidates.map((candidate) => ({
    file: path.basename(candidate),
    present: fs.existsSync(candidate),
  }));
  report.install.userScope = isStrictSubdir(installDir, localAppData);
  report.install.registryEntries = registryResidual(productName, identifier);

  // ---- 2. app run (process-level smoke; tray Quit is not driven here) -----
  if (fs.existsSync(appExe)) {
    const appEnv = Object.fromEntries(
      options.appEnv.map((pair) => {
        const index = pair.indexOf("=");
        return index === -1 ? [pair, "1"] : [pair.slice(0, index), pair.slice(index + 1)];
      }),
    );
    const appChild = spawnHidden(appExe, [], appEnv);
    watcher.registerRoot(appChild.pid);
    report.appRun = { status: "running", launched: true, pid: appChild.pid };
    const resolved = await waitFor(
      () => listProcessDetails().find((proc) => proc.pid === appChild.pid) ?? null,
      Math.min(options.timeoutMs, 30000),
      options.pollMs,
      watcher,
    );
    report.appRun.resolvedHost = Boolean(resolved);
    report.appRun.resolvedPath = resolved?.path ?? null;
    await waitWithPolling(options.appRunMs, options.pollMs, watcher);
    const treeBeforeKill = listProcessDetails();
    const descendants = descendantsOf(treeBeforeKill, appChild.pid);
    report.appRun.descendants = descendants.map(summariseProcess);
    const tracked = new Set(descendants.map((proc) => proc.pid));
    if (resolved) {
      report.appRun.aliveAfterRunMs = treeBeforeKill.some((proc) => proc.pid === appChild.pid);
    }
    killTree(appChild.pid);
    const cleanupWait = await waitFor(
      () => {
        const current = listProcessDetails();
        const residual = current.filter(
          (proc) => proc.pid === appChild.pid || tracked.has(proc.pid) || pathStartsWith(proc.path ?? "", installDir),
        );
        return residual.length === 0 ? [] : null;
      },
      5000,
      options.pollMs,
      watcher,
    );
    const afterKill = listProcessDetails();
    const residualNow = afterKill.filter(
      (proc) => proc.pid === appChild.pid || tracked.has(proc.pid) || pathStartsWith(proc.path ?? "", installDir),
    );
    report.appRun.residualProcesses = cleanupWait ? [] : residualNow.map(summariseProcess);
    report.appRun.cleanupClean = report.appRun.residualProcesses.length === 0;
    report.appRun.status = "executed";
  } else {
    report.appRun.reason = `installed executable not found at ${path.basename(appExe)}`;
  }

  // ---- 3. daemon silent start/stop ---------------------------------------
  if (options.daemonCmd && options.daemonCmd.length > 0) {
    const [daemonExe, ...daemonArgs] = options.daemonCmd;
    const baselinePids = new Set(listProcessDetails().map((proc) => proc.pid));
    const daemonChild = spawnHidden(daemonExe, daemonArgs, {});
    watcher.registerRoot(daemonChild.pid);
    const daemonStart = Date.now();
    const startedDetails = await waitFor(
      () => listProcessDetails().find((proc) => proc.pid === daemonChild.pid) ?? null,
      15000,
      options.pollMs,
      watcher,
    );
    let rootProcs = [];
    let expectedExeMatched = null;
    if (options.daemonExpectedExe) {
      const expected = options.daemonExpectedExe;
      const identify = options.daemonIdentify ?? "";
      rootProcs =
        (await waitFor(
          () => {
            const matches = listProcessDetails().filter(
              (proc) =>
                !baselinePids.has(proc.pid) &&
                proc.pid !== process.pid &&
                proc.path &&
                path.resolve(proc.path).toLowerCase() === path.resolve(expected).toLowerCase() &&
                (!identify || String(proc.commandLine ?? "").includes(identify)),
            );
            return matches.length > 0 ? matches : null;
          },
          15000,
          options.pollMs,
          watcher,
        )) ?? [];
      expectedExeMatched = rootProcs.length > 0;
      if (!expectedExeMatched && startedDetails) {
        rootProcs = [startedDetails];
      }
    } else if (startedDetails) {
      rootProcs = [startedDetails];
    }
    const tracked = new Map();
    for (const root of rootProcs) {
      watcher.registerRoot(root.pid);
      for (const child of descendantsOf(listProcessDetails(), root.pid)) tracked.set(child.pid, child);
      tracked.set(root.pid, root);
    }
    await waitWithPolling(500, options.pollMs, watcher);
    const runningProcs = rootProcs.length > 0 ? listProcessDetails().filter((p) => tracked.has(p.pid)) : [];
    const trackedIds = [...tracked.keys()];
    let stopCommand = null;
    let stopCommandExitCode = null;
    let stopCommandSucceeded = null;
    let stopResult = {
      gracefulAttempted: false,
      gracefulSucceeded: false,
      forcedFallbackUsed: false,
      residual: [],
    };
    if (rootProcs.length > 0) {
      if (options.daemonStopCmd && options.daemonStopCmd.length > 0) {
        const [stopExe, ...stopArgs] = options.daemonStopCmd;
        const stopChild = spawnHidden(stopExe, stopArgs, {});
        watcher.registerRoot(stopChild.pid);
        const stopRun = await waitForChildExit(stopChild, Math.min(options.timeoutMs, 30000), options.pollMs, watcher);
        const stopDeadline = Date.now() + options.daemonStopGraceMs;
        while (Date.now() < stopDeadline) {
          watcher.poll();
          const current = listProcessDetails();
          if (!trackedIds.some((pid) => current.some((p) => p.pid === pid))) break;
          await delay(Math.min(options.pollMs, Math.max(1, stopDeadline - Date.now())));
        }
        watcher.poll();
        const afterCmd = listProcessDetails();
        const left = trackedIds.filter((pid) => afterCmd.some((p) => p.pid === pid));
        if (left.length === 0) {
          stopResult.gracefulAttempted = true;
          stopResult.gracefulSucceeded = stopRun.exitCode === 0 && !stopRun.timedOut;
        } else {
          for (const pid of left) killTree(pid);
          const afterForce = await waitFor(
            () => {
              const current = listProcessDetails();
              const remaining = trackedIds.filter((pid) => current.some((p) => p.pid === pid));
              return remaining.length === 0 ? [] : null;
            },
            5000,
            options.pollMs,
            watcher,
          );
          stopResult.forcedFallbackUsed = true;
          stopResult.residual = afterForce ? [] : listProcessDetails().filter((p) => trackedIds.includes(p.pid));
        }
        stopCommand = { executable: path.basename(stopExe), argumentCount: stopArgs.length };
        stopCommandExitCode = stopRun.exitCode;
        stopCommandSucceeded = stopRun.exitCode === 0 && !stopRun.timedOut;
      } else {
        await waitWithPolling(500, options.pollMs, watcher);
        stopResult = await stopProcessTree(
          rootProcs[0].pid,
          rootProcs.map((proc) => proc.pid),
          options,
          watcher,
        );
      }
    }
    const afterStop = listProcessDetails();
    const residual =
      stopResult.residual.length > 0
        ? stopResult.residual
        : afterStop.filter(
            (proc) =>
              trackedIds.includes(proc.pid) ||
              (options.daemonExpectedExe &&
                proc.path &&
                path.resolve(proc.path).toLowerCase() === path.resolve(options.daemonExpectedExe).toLowerCase() &&
                !baselinePids.has(proc.pid) &&
                (!options.daemonIdentify || String(proc.commandLine ?? "").includes(options.daemonIdentify))),
          );
    report.daemon = {
      status: "executed",
      executable: path.basename(daemonExe),
      argumentCount: daemonArgs.length,
      started: rootProcs.length > 0 && runningProcs.length > 0,
      rootPids: rootProcs.map((p) => p.pid),
      expectedExe: options.daemonExpectedExe ? path.basename(options.daemonExpectedExe) : null,
      expectedExeMatched,
      identifyFilterSupplied: Boolean(options.daemonIdentify),
      descendantsWhileRunning: [...tracked.values()]
        .filter((p) => !rootProcs.some((r) => r.pid === p.pid))
        .map(summariseProcess),
      stopModeRequested: options.daemonStopMode,
      stopCommand,
      stopCommandExitCode,
      stopCommandSucceeded,
      gracefulStopAttempted: stopResult.gracefulAttempted,
      gracefulStopSucceeded: stopResult.gracefulSucceeded,
      forcedFallbackUsed: stopResult.forcedFallbackUsed,
      residualAfterStop: residual.map(summariseProcess),
      treeCleaned: residual.length === 0,
      elapsedMs: Date.now() - daemonStart,
    };
  }

  // ---- 4. uninstall -------------------------------------------------------
  if (!options.skipUninstall) {
    const target = uninstallerCandidates.find((candidate) => fs.existsSync(candidate)) ?? null;
    report.uninstall.uninstallerFound = Boolean(target);
    report.uninstall.attempted = Boolean(target);
    if (target) {
      const args = ["/S"];
      if (options.deleteAppData) args.push("/DELETEAPPDATA");
      const child = spawnHidden(target, args, {});
      watcher.registerRoot(child.pid);
      const result = await waitForChildExit(child, options.timeoutMs, options.pollMs, watcher);
      if (result.timedOut) killTree(child.pid);
      report.uninstall.exitCode = result.exitCode;
      report.uninstall.timedOut = result.timedOut;
      report.uninstall.deleteAppData = options.deleteAppData;
      report.uninstall.uninstaller = path.basename(target);
      await waitFor(
        () => !fs.existsSync(installDir) && registryResidual(productName, identifier).length === 0,
        10000,
        options.pollMs,
        watcher,
      );
      await waitWithPolling(1000, options.pollMs, watcher);
    } else {
      report.uninstall.reason = "uninstaller executable not found";
    }
    const details = listProcessDetails();
    const appExeName = path.basename(appExe).toLowerCase();
    report.uninstall.residualProcesses = details
      .filter((proc) => pathStartsWith(proc.path ?? "", installDir) || proc.name === appExeName)
      .map(summariseProcess);
    report.uninstall.installDirExists = fs.existsSync(installDir);
    report.uninstall.residualFiles = listFilesRecursive(installDir);
    report.uninstall.residualRegistry = registryResidual(productName, identifier);
    report.uninstall.residualAppData = appDataDirs.map((dir) => ({
      root: path.basename(path.dirname(dir)) + "/" + path.basename(dir),
      exists: fs.existsSync(dir),
      files: listFilesRecursive(dir).map((file) => path.relative(dir, file)),
    }));
  }

  // ---- 5. verdicts --------------------------------------------------------
  report.consoleFlash.samples = watcher.state.flashes;
  report.consoleFlash.unattributed = watcher.state.unattributed;
  report.consoleFlash.detailsUnavailable = watcher.state.detailsUnavailable;
  report.consoleFlash.pollCount = watcher.state.pollCount;
  report.consoleFlash.observed = watcher.state.flashes.length > 0 || watcher.state.unattributed.length > 0;
  report.uac.consentProcesses = watcher.state.uacProcesses;
  report.uac.promptObserved = watcher.state.uacProcesses.length > 0 || report.uac.evidence.length > 0;

  const residualAppData =
    report.uninstall.residualAppData?.filter((entry) => entry.exists || entry.files.length > 0) ?? [];
  const uninstallClean = options.skipUninstall
    ? null
    : Boolean(
        report.uninstall.uninstallerFound &&
          report.uninstall.attempted &&
          report.uninstall.exitCode === 0 &&
          report.uninstall.timedOut === false &&
          report.uninstall.installDirExists === false &&
          report.uninstall.residualProcesses.length === 0 &&
          report.uninstall.residualFiles.length === 0 &&
          report.uninstall.residualRegistry.length === 0 &&
          residualAppData.length === 0,
      );
  const daemonSilent =
    report.daemon.status === "skipped"
      ? null
      : Boolean(
          report.daemon.started &&
            report.daemon.treeCleaned &&
            report.daemon.expectedExeMatched !== false &&
            report.daemon.stopCommandSucceeded !== false,
        );

  report.verdict = {
    installerIntegrity: sha256Verified,
    installSucceeded:
      report.install.exitCode === 0 &&
      !report.install.timedOut &&
      report.install.appExePresent === true &&
      report.install.uninstallerCandidates.some((candidate) => candidate.present),
    userScopeInstall: report.install.userScope === true,
    noUacPrompt: report.uac.promptObserved === false,
    noConsoleFlash:
      report.consoleFlash.observed === false && report.consoleFlash.detailsUnavailable === false,
    appRunClean:
      report.appRun.status === "executed" &&
      report.appRun.resolvedHost === true &&
      report.appRun.aliveAfterRunMs === true &&
      report.appRun.cleanupClean === true,
    daemonSilent,
    uninstallClean,
  };
  report.verdict.allPassed = Boolean(
    report.verdict.installerIntegrity !== false &&
      report.verdict.installSucceeded &&
      report.verdict.userScopeInstall &&
      report.verdict.noUacPrompt &&
      report.verdict.noConsoleFlash &&
      report.verdict.appRunClean &&
      report.verdict.daemonSilent !== false &&
      report.verdict.uninstallClean === true,
  );

  const outPath = options.out ?? path.join(process.cwd(), "m2-06-acceptance-report.json");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(`report: ${outPath}`);
  console.log(JSON.stringify(report.verdict, null, 2));
  process.exit(report.verdict.allPassed ? EXIT_OK : EXIT_VERDICT_FAILED);
}

function isMainModule() {
  return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

export {
  buildNsisInstallArgs,
  createWatcher,
  isStrictSubdir,
  parseArgs,
  pathStartsWith,
  resolveExpectedSha256,
  waitFor,
  waitForChildExit,
  waitWithPolling,
};

if (isMainModule()) {
  main().catch((error) => {
    console.error(`unexpected acceptance error: ${error?.message ?? String(error)}`);
    process.exit(EXIT_USAGE);
  });
}
