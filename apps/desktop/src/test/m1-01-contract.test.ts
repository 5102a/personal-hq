import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const DESKTOP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const STRICT_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src ipc: http://ipc.localhost; frame-src 'none'; object-src 'none'";

interface TauriConfig {
  productName?: string;
  bundle?: {
    active?: boolean;
    targets?: string[];
    createUpdaterArtifacts?: boolean;
    signCommand?: unknown;
    windows?: {
      certificateThumbprint?: string;
      digestAlgorithm?: string;
      signCommand?: unknown;
      timestampUrl?: string;
      nsis?: { installMode?: string };
    };
  };
  app?: {
    security?: {
      csp?: string;
      capabilities?: string[];
    };
  };
}

interface CapabilityConfig {
  windows?: string[];
  permissions?: string[];
}

function read(relativePath: string): string {
  return readFileSync(resolve(DESKTOP_ROOT, relativePath), "utf8").replace(
    /\r\n/g,
    "\n",
  );
}

/**
 * Every renderer source file under `src`, excluding the test directory and
 * colocated `*.test.ts(x)` files. The scan is recursive so a newly added view,
 * hook or component is covered by the transport ban without editing this list.
 */
function listRendererFiles(): string[] {
  const root = resolve(DESKTOP_ROOT, "src");
  const files: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (relative(root, absolute) === "test") {
          continue;
        }
        walk(absolute);
        continue;
      }
      if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) {
        continue;
      }
      files.push(relative(DESKTOP_ROOT, absolute).split("\\").join("/"));
    }
  };
  walk(root);
  return files.sort();
}

describe("M1-01 desktop skeleton contract", () => {
  it("keeps the strict CSP and enables only the unsigned-dev NSIS bundle", () => {
    const config = JSON.parse(read("src-tauri/tauri.conf.json")) as TauriConfig;

    expect(config.productName).toBe("Personal HQ");
    expect(config.app?.security?.csp).toBe(STRICT_CSP);
    expect(config.app?.security?.capabilities).toEqual(["default"]);
    expect(config.bundle?.active).toBe(true);
    expect(config.bundle?.targets).toEqual(["nsis"]);
    expect(config.bundle?.createUpdaterArtifacts).toBe(false);
    expect(config.bundle?.windows?.nsis?.installMode).toBe("currentUser");
    expect(config.bundle?.signCommand).toBeUndefined();
    expect(config.bundle?.windows?.certificateThumbprint).toBeUndefined();
    expect(config.bundle?.windows?.digestAlgorithm).toBeUndefined();
    expect(config.bundle?.windows?.signCommand).toBeUndefined();
    expect(config.bundle?.windows?.timestampUrl).toBeUndefined();
  });

  it("keeps the M2-06 bundle:win script and ignored evidence directory", () => {
    const packageJson = JSON.parse(read("package.json")) as {
      scripts?: Record<string, string>;
    };
    const gitignore = read(".gitignore");

    expect(packageJson.scripts?.["bundle:win"]).toBe(
      "node scripts/package-win.mjs",
    );
    expect(gitignore).toContain("dist-bundle/");
  });

  it("keeps the M1-01 capability allow-list minimal", () => {
    const capability = JSON.parse(
      read("src-tauri/capabilities/default.json"),
    ) as CapabilityConfig;
    const permissions = capability.permissions ?? [];

    expect(capability.windows).toEqual(["main"]);
    expect(permissions).toContain("core:window:allow-hide");
    expect(permissions).toContain("core:window:allow-show");
    expect(permissions.every((permission) => permission.startsWith("core:"))).toBe(true);
    expect(permissions.some((permission) => permission.includes("shell:"))).toBe(false);
    expect(permissions.some((permission) => permission.includes("fs:"))).toBe(false);
  });

  it("pre-locks the M1-02..M1-04 Rust modules and uses the Windows GUI subsystem", () => {
    const modules = [
      "env",
      "logging",
      "proc",
      "sanitize",
      "sf_client",
      "stream_buffer",
      "ad_probe",
      "desktop_db",
      "pa_client",
    ];
    const libSource = read("src-tauri/src/lib.rs");
    const mainSource = read("src-tauri/src/main.rs");
    const cargoSource = read("src-tauri/Cargo.toml");

    for (const moduleName of modules) {
      expect(libSource).toContain(`pub mod ${moduleName};`);
      expect(read(`src-tauri/src/${moduleName}.rs`)).toContain("//!");
    }

    expect(mainSource).toContain(
      '#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]',
    );
    expect(libSource).toContain("TrayIconBuilder::with_id");
    expect(libSource).toContain("CloseRequested");
    expect(libSource).toContain("api.prevent_close()");
    expect(libSource).toContain("desktop_get_status");
    expect(libSource).toContain("desktop_window_hide");
    expect(libSource).toContain("desktop_app_quit");

    for (const crateName of [
      "tauri",
      "serde",
      "serde_json",
      "thiserror",
      "regex",
      "chrono",
      "uuid",
      "tokio",
      "reqwest",
      "tokio-tungstenite",
      "futures-util",
      "url",
      "bytes",
      "http",
      "rusqlite",
      "sha2",
      "windows-sys",
      "tempfile",
    ]) {
      expect(cargoSource).toContain(`${crateName} =`);
    }
  });

  it("keeps the renderer free of raw HTML injection and direct loopback transports", () => {
    const rendererFiles = listRendererFiles();

    // The recursive scan must really cover the read-only views, their data
    // layer, shared components, hooks and navigation model.
    for (const required of [
      "src/App.tsx",
      "src/main.tsx",
      "src/ipc/client.ts",
      "src/ipc/commands.ts",
      "src/ipc/errors.ts",
      "src/store/queryClient.ts",
      "src/store/queryKeys.ts",
      "src/store/workbenchStore.ts",
      "src/layout/ShellWorkbench.tsx",
      "src/layout/SourceCard.tsx",
      "src/layout/StatusBanners.tsx",
      "src/layout/navSections.ts",
      "src/components/StatePanel.tsx",
      "src/components/VirtualList.tsx",
      "src/views/OverviewView.tsx",
      "src/views/data/ViewSourcesProvider.tsx",
      "src/views/hooks/useViewData.ts",
      "src/vite-env.d.ts",
    ]) {
      expect(rendererFiles).toContain(required);
    }

    for (const file of rendererFiles) {
      const source = read(file);
      expect(source).not.toMatch(/dangerouslySetInnerHTML\s*=/);
      expect(source).not.toMatch(/\bfetch\s*\(/);
      expect(source).not.toMatch(/\bnew\s+WebSocket\s*\(/);
      expect(source).not.toMatch(/\bnew\s+EventSource\s*\(/);
      expect(source).not.toMatch(/\bXMLHttpRequest\b/);
    }

    const indexHtml = read("index.html");
    expect(indexHtml).not.toMatch(/https?:\/\//i);
    expect(read("vite.config.ts")).toMatch(/sourcemap:\s*false/);
  });

  it("keeps npm and Cargo lockfiles on public registries", () => {
    const pnpmLock = read("pnpm-lock.yaml");
    const cargoLock = read("src-tauri/Cargo.lock");
    const cargoSources = cargoLock
      .split(/\r?\n/)
      .filter((line) => line.startsWith("source = "));

    expect(pnpmLock).toContain("lockfileVersion: '9.0'");
    expect(pnpmLock).not.toMatch(/tarball:\s*https?:\/\//i);
    expect(pnpmLock).not.toMatch(/\b(?:git|github|gitlab|bitbucket|file|link):/i);

    expect(cargoSources.length).toBeGreaterThan(0);
    expect(
      cargoSources.every(
        (line) => line === 'source = "registry+https://github.com/rust-lang/crates.io-index"',
      ),
    ).toBe(true);
  });

  it("keeps status semantics evidence-based and gates the tray smoke runner", () => {
    const libSource = read("src-tauri/src/lib.rs");
    const dtoSource = read("src/ipc/dto.ts");
    const workbenchSource = read("src/layout/ShellWorkbench.tsx");
    const appSource = read("src/App.tsx");
    const cargoSource = read("src-tauri/Cargo.toml");
    const packageJson = JSON.parse(read("package.json")) as {
      scripts?: Record<string, string>;
    };
    const runner = read("scripts/m1-01-tray-smoke.py");

    expect(libSource).toContain("tray_configured");
    expect(libSource).toContain("csp_configured");
    expect(dtoSource).toContain("trayConfigured");
    expect(dtoSource).toContain("cspConfigured");
    for (const source of [dtoSource, workbenchSource]) {
      expect(source).toContain("trayConfigured");
      expect(source).toContain("cspConfigured");
    }
    for (const retired of [
      "tray_enabled",
      "csp_enforced",
      "trayEnabled",
      "cspEnforced",
      "strict-self-only",
    ]) {
      expect(libSource + dtoSource + workbenchSource + appSource).not.toContain(retired);
    }

    expect(libSource).toContain("app.tray_by_id(TRAY_ID).is_some()");
    expect(libSource).toContain("csp_matches_strict(");
    expect(libSource).toContain("pub fn dispatch_tray_action");
    expect(cargoSource).toMatch(/\[features\][\s\S]*^tray-smoke = \[\]$/m);

    const gatedWindows = '#[cfg(all(target_os = "windows", feature = "tray-smoke"))]';
    expect(libSource).toContain(`${gatedWindows}\nconst TRAY_SMOKE_ENV`);
    expect(libSource).toContain(`${gatedWindows}\nfn run_tray_smoke`);
    expect(libSource).toContain(`${gatedWindows}\nuse tauri::RunEvent`);
    expect(libSource).toContain(`${gatedWindows}\n    if let Ok(report_path) = std::env::var(TRAY_SMOKE_ENV)`);
    expect(libSource).not.toContain('#[cfg(target_os = "windows")]\nfn run_tray_smoke');
    expect(libSource).toContain("RunEvent::Ready");
    expect(libSource).toContain("RunEvent::Exit");
    expect(libSource).toContain("PERSONAL_HQ_M1_01_TRAY_SMOKE_REPORT");
    expect(packageJson.scripts?.["test:tray"]).toBe("python -I -B scripts/m1-01-tray-smoke.py");
    expect(packageJson.scripts?.["test:release-security"]).toBe(
      "python -I -B scripts/m1-01-release-security-check.py",
    );
    expect(runner).toContain('FEATURE = "tray-smoke"');
    expect(runner).toContain('TARGET_DIR_NAME = "target-tray-smoke"');
    expect(runner).toContain('"--features"');
    expect(runner).toContain('"--target-dir"');
    expect(runner).toContain("CREATE_NO_WINDOW");
    expect(runner).toContain("PostMessageW");
    expect(runner).toContain("tray_icon_app");
    expect(runner).not.toMatch(/C:[\\/]Users[\\/]/i);

    const releaseSecurity = read("scripts/m1-01-release-security-check.py");
    expect(releaseSecurity).toContain("PERSONAL_HQ_M1_01_TRAY_SMOKE_REPORT");
    expect(releaseSecurity).toContain("foundForbiddenMarkers");
    expect(releaseSecurity).toContain("CREATE_NO_WINDOW");
    expect(releaseSecurity).toContain("subsystem");
    expect(releaseSecurity).not.toMatch(/C:[\\/]Users[\\/]/i);
  });
});
