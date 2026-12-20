import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const DESKTOP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const PACKAGE_WIN_MJS = resolve(DESKTOP_ROOT, "scripts/package-win.mjs");
const ACCEPTANCE_MJS = resolve(DESKTOP_ROOT, "scripts/package-win-acceptance.mjs");
const SANDBOX_PS1 = resolve(DESKTOP_ROOT, "scripts/package-win-sandbox.ps1");

interface PackageWinModule {
  assertBundleConfig: (conf: Record<string, unknown>) => string[];
  parseSha256Sums: (text: string) => {
    ok: boolean;
    entries: Array<{ sha256: string; file: string }>;
    error: string | null;
  };
  readInstallerExecutionLevel: (text: string) => string | null;
  scanArtifact: (buffer: Buffer) => {
    forbidden: Array<{ id: string; count: number; sample: string | null }>;
    informational: Array<{ id: string; count: number }>;
  };
  verifyManifest: (
    manifestTarget: string,
    installerOverride?: string | null,
  ) => {
    ok: boolean;
    problems: string[];
    expectedSha256: string | null;
    actualSha256: string | null;
  };
}

interface WatcherInstance {
  state: {
    flashes: Array<{ pid: number; name: string; attribution: string }>;
    unattributed: Array<{ pid: number; name: string; attribution: string }>;
    uacProcesses: Array<{ pid: number; name: string }>;
    detailsUnavailable: boolean;
    pollCount: number;
  };
  registerRoot: (pid: number) => void;
  poll: () => void;
}

interface AcceptanceModule {
  buildNsisInstallArgs: (installDir: string) => string[];
  createWatcher: (deps?: {
    listNames?: () => string[] | null;
    listDetails?: () => Array<{
      pid: number;
      ppid: number;
      name: string;
      path: string | null;
      commandLine: string;
    }>;
    harnessPid?: number;
  }) => WatcherInstance;
  isStrictSubdir: (candidate: string, base: string) => boolean;
  pathStartsWith: (candidate: string, base: string) => boolean;
  resolveExpectedSha256: (
    installerPath: string,
    expectedSha256: string | null,
    sha256SumsPath: string | null,
  ) => string | null;
  waitFor: <T>(
    predicate: () => T | null,
    timeoutMs: number,
    pollMs: number,
    watcher?: WatcherInstance | null,
  ) => Promise<T | null>;
  waitWithPolling: (
    durationMs: number,
    pollMs: number,
    watcher?: WatcherInstance | null,
  ) => Promise<void>;
}

async function loadPackageWin(): Promise<PackageWinModule> {
  return (await import(pathToFileURL(PACKAGE_WIN_MJS).href)) as PackageWinModule;
}

async function loadAcceptance(): Promise<AcceptanceModule> {
  return (await import(pathToFileURL(ACCEPTANCE_MJS).href)) as AcceptanceModule;
}

describe("M2-06 packaging & isolated acceptance contract", () => {
  it("P1-1: waitWithPolling and waitFor catch transient mid-wait console flash and UAC processes", async () => {
    const mod = await loadAcceptance();
    const start = Date.now();
    const harnessPid = 1000;
    const testedRootPid = 2000;

    const snapshot = () => {
      const elapsed = Date.now() - start;
      const base = [
        { pid: 1, ppid: 0, name: "system", path: null, commandLine: "" },
        { pid: harnessPid, ppid: 1, name: "node.exe", path: null, commandLine: "" },
        { pid: testedRootPid, ppid: harnessPid, name: "personal-hq-desktop.exe", path: null, commandLine: "" },
      ];
      if (elapsed >= 60 && elapsed <= 220) {
        return [
          ...base,
          { pid: 3001, ppid: testedRootPid, name: "cmd.exe", path: null, commandLine: "cmd.exe /c transient" },
          { pid: 3002, ppid: testedRootPid, name: "consent.exe", path: null, commandLine: "consent.exe" },
        ];
      }
      return base;
    };

    const watcher = mod.createWatcher({
      harnessPid,
      listNames: () => snapshot().map((p) => p.name),
      listDetails: snapshot,
    });
    watcher.registerRoot(testedRootPid);

    await mod.waitWithPolling(320, 30, watcher);

    expect(watcher.state.pollCount).toBeGreaterThanOrEqual(5);
    expect(watcher.state.flashes).toHaveLength(1);
    expect(watcher.state.flashes[0]).toMatchObject({
      pid: 3001,
      name: "cmd.exe",
      attribution: "tested-tree",
    });
    expect(watcher.state.uacProcesses).toHaveLength(1);
    expect(watcher.state.uacProcesses[0]).toMatchObject({
      pid: 3002,
      name: "consent.exe",
    });

    // waitFor must also keep polling the watcher while waiting for a predicate.
    let checks = 0;
    const beforeCount = watcher.state.pollCount;
    const resolved = await mod.waitFor(
      () => {
        checks += 1;
        return checks >= 3 ? "ready" : null;
      },
      500,
      20,
      watcher,
    );
    expect(resolved).toBe("ready");
    expect(watcher.state.pollCount).toBeGreaterThanOrEqual(beforeCount + 3);
  });

  it("P2-1: formats NSIS /D= unquoted as the final argument and uses verbatim spawning", async () => {
    const mod = await loadAcceptance();
    const targetDir = resolve("C:", "Temp", "Personal HQ");
    const args = mod.buildNsisInstallArgs(targetDir);

    expect(args).toEqual(["/S", `/D=${targetDir}`]);
    expect(args[args.length - 1]?.startsWith("/D=")).toBe(true);
    expect(args[args.length - 1]?.includes('"')).toBe(false);
    expect(() => mod.buildNsisInstallArgs('C:\\Temp\\Bad"Quote')).toThrow(/quotes\/newlines/i);

    const acceptanceSrc = readFileSync(ACCEPTANCE_MJS, "utf8");
    expect(acceptanceSrc).toContain("windowsVerbatimArguments: true");
  });

  it("P2-2: enforces strict subdirectory boundary against prefix collisions and traversal", async () => {
    const mod = await loadAcceptance();
    const base = resolve("C:", "SandboxBase", "AppData", "Local");

    expect(mod.isStrictSubdir(join(base, "Personal HQ"), base)).toBe(true);
    expect(mod.isStrictSubdir(base, base)).toBe(false);
    expect(mod.isStrictSubdir(`${base}Evil\\Personal HQ`, base)).toBe(false);
    expect(mod.isStrictSubdir(join(base, "..", "..", "Temp", "evil"), base)).toBe(false);
  });

  it("P2-3: detects lowercase and forward-slash user paths, fixes source-map-url id, and rejects signing extras", async () => {
    const mod = await loadPackageWin();

    const lowerBackslash = ["c:", "users", "user", "secret.txt"].join("\\");
    const lowerSlash = ["c:", "users", "user", "secret.txt"].join("/");
    const lowerUnc = ["", "", "buildhost", "users", "user", "file.txt"].join("\\");
    const payload = Buffer.from(
      `${lowerBackslash}\n${lowerSlash}\n${lowerUnc}\n//# sourceMappingURL=app.js.map\n`,
      "utf8",
    );

    const scan = mod.scanArtifact(payload);
    const ids = scan.forbidden.map((f) => f.id);
    expect(ids).toContain("absolute-windows-user-path");
    expect(scan.forbidden.find((f) => f.id === "absolute-windows-user-path")?.count).toBe(2);
    expect(ids).toContain("absolute-unc-user-path");
    expect(ids).toContain("source-map-url");
    expect(ids).not.toContain("source-mapsource-url");

    const baseConf = {
      identifier: "io.github.5102a.personal-hq.desktop",
      bundle: {
        active: true,
        targets: ["nsis"],
        createUpdaterArtifacts: false,
        windows: { nsis: { installMode: "currentUser" } },
      },
    };
    expect(mod.assertBundleConfig(baseConf)).toEqual([]);
    expect(
      mod.assertBundleConfig({
        ...baseConf,
        bundle: {
          ...baseConf.bundle,
          windows: { ...baseConf.bundle.windows, timestampUrl: "http://timestamp.example" },
        },
      }),
    ).toHaveLength(1);
    expect(
      mod.assertBundleConfig({
        ...baseConf,
        bundle: {
          ...baseConf.bundle,
          windows: { ...baseConf.bundle.windows, digestAlgorithm: "sha256" },
        },
      }),
    ).toHaveLength(1);
  });

  it("P2-4: verifies manifest/SHA256SUMS standalone and fails closed on tampering", async () => {
    const pkg = await loadPackageWin();
    const acc = await loadAcceptance();
    const dir = mkdtempSync(join(os.tmpdir(), "m2-06-manifest-test-"));
    try {
      const installerName = "Personal HQ_0.1.0_x64-setup.exe";
      const installerPath = join(dir, installerName);
      const installerBytes = Buffer.from("synthetic-unsigned-dev-installer-bytes", "utf8");
      writeFileSync(installerPath, installerBytes);
      const sha256 = createHash("sha256").update(installerBytes).digest("hex");

      const sumsPath = join(dir, "SHA256SUMS.txt");
      writeFileSync(sumsPath, `${sha256}  ${installerName}\n`, "utf8");

      const manifestPath = join(dir, "bundle-manifest.json");
      const validManifest = {
        schema: "personal-hq-bundle/v1",
        milestone: "M2-06",
        installMode: "currentUser",
        installerExecutionLevel: "asInvoker",
        installer: { file: installerName, sizeBytes: installerBytes.byteLength, sha256 },
        scan: { passed: true, forbidden: [] },
      };
      writeFileSync(manifestPath, JSON.stringify(validManifest, null, 2), "utf8");

      // Valid verification passes
      const ok = pkg.verifyManifest(dir);
      expect(ok.ok).toBe(true);
      expect(ok.problems).toEqual([]);
      expect(ok.actualSha256).toBe(sha256);

      // Acceptance helper resolves SHA256 from sums file and validates matching inline hash
      expect(acc.resolveExpectedSha256(installerPath, null, sumsPath)).toBe(sha256);
      expect(acc.resolveExpectedSha256(installerPath, sha256, sumsPath)).toBe(sha256);
      expect(() => acc.resolveExpectedSha256(installerPath, "not-a-hash", null)).toThrow(/64-character hex/);
      expect(() =>
        acc.resolveExpectedSha256(installerPath, "0".repeat(64), sumsPath),
      ).toThrow(/conflicts/);

      // Tampering installer bytes fails closed
      writeFileSync(installerPath, Buffer.from("tampered-installer-payload", "utf8"));
      const tampered = pkg.verifyManifest(dir);
      expect(tampered.ok).toBe(false);
      expect(tampered.problems.some((p) => p.includes("SHA256 mismatch"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("P2-5 & P2-6: keeps UTF-8 BOM and XML executionLevel in sandbox script, and preserves daemon fields in acceptance script", () => {
    const ps1Bytes = readFileSync(SANDBOX_PS1);
    expect(ps1Bytes[0]).toBe(0xef);
    expect(ps1Bytes[1]).toBe(0xbb);
    expect(ps1Bytes[2]).toBe(0xbf);

    const ps1Text = ps1Bytes.toString("utf8").replace(/^\uFEFF/, "");
    expect(ps1Text).not.toContain("$selfSnapshots");
    expect(ps1Text).toContain('requestedExecutionLevel\\s+level\\s*=\\s*"requireAdministrator"');
    expect(ps1Text).toContain('requestedExecutionLevel\\s+level\\s*=\\s*"highestAvailable"');
    expect(ps1Text).toContain("function Wait-WithPolling");
    expect(ps1Text).toContain("function Test-PathUnderBase");
    expect(ps1Text).toContain("function Format-NsisInstallArguments");

    const accText = readFileSync(ACCEPTANCE_MJS, "utf8");
    expect(accText).toContain("watcher.registerRoot(daemonChild.pid)");
    expect(accText).toContain("watcher.registerRoot(stopChild.pid)");
    expect(accText).toContain("stopCommand,");
    expect(accText).toContain("stopCommandExitCode,");

    if (process.platform === "win32") {
      // Verify PowerShell AST parse = 0 errors and Test-PathUnderBase / Format-NsisInstallArguments behavior.
      const probe = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-WindowStyle",
          "Hidden",
          "-Command",
          `$src = [System.IO.File]::ReadAllText('${SANDBOX_PS1.replace(/'/g, "''")}', [System.Text.Encoding]::UTF8); ` +
            "$t=$null;$e=$null;$ast=[System.Management.Automation.Language.Parser]::ParseInput($src,[ref]$t,[ref]$e); " +
            "if($e.Count -gt 0){exit 10}; " +
            "foreach($fn in $ast.FindAll({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and ($n.Name -in @('Test-PathUnderBase','Format-NsisInstallArguments'))},$true)){Invoke-Expression $fn.Extent.Text}; " +
            "$b='C:\\SandboxBase\\AppData\\Local'; " +
            "if(-not (Test-PathUnderBase 'C:\\SandboxBase\\AppData\\Local\\Personal HQ' $b -StrictChild)){exit 11}; " +
            "if(Test-PathUnderBase 'C:\\SandboxBase\\AppData\\LocalEvil\\Personal HQ' $b -StrictChild){exit 12}; " +
            "if(Test-PathUnderBase 'C:\\SandboxBase\\AppData\\Local\\..\\..\\Temp\\evil' $b -StrictChild){exit 13}; " +
            "if(Test-PathUnderBase $b $b -StrictChild){exit 14}; " +
            "$a = Format-NsisInstallArguments 'C:\\SandboxBase\\AppData\\Local\\Personal HQ'; " +
            "if($a -ne '/S /D=C:\\SandboxBase\\AppData\\Local\\Personal HQ'){exit 15}; " +
            "Write-Output 'PS1_OK'",
        ],
        { windowsHide: true, encoding: "utf8" },
      );
      expect(probe.status).toBe(0);
      expect(probe.stdout.trim()).toBe("PS1_OK");
    }
  });
});
