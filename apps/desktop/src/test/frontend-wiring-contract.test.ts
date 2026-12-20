import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const DESKTOP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function read(relativePath: string): string {
  return readFileSync(resolve(DESKTOP_ROOT, relativePath), "utf8").replace(/\r\n/g, "\n");
}

describe("desktop frontend wiring contract", () => {
  it("mounts ShellWorkbench and removes the legacy skeleton bridge", () => {
    const appSource = read("src/App.tsx");

    expect(appSource).toContain('import ShellWorkbench from "./layout/ShellWorkbench"');
    expect(appSource).toContain("<ShellWorkbench />");
    expect(appSource).not.toContain("ipc/skeleton");
    expect(appSource).not.toContain("OFFLINE_SKELETON_STATUS");
    expect(existsSync(resolve(DESKTOP_ROOT, "src/ipc/skeleton.ts"))).toBe(false);
  });

  it("creates the renderer query client through createDesktopQueryClient", () => {
    const mainSource = read("src/main.tsx");

    expect(mainSource).toContain('import { createDesktopQueryClient } from "./store/queryClient"');
    expect(mainSource).toContain("createDesktopQueryClient()");
    expect(mainSource).not.toMatch(/\bnew\s+QueryClient\s*\(/);
    expect(mainSource).toContain("<QueryClientProvider client={queryClient}>");
  });
});
