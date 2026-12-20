import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

/**
 * Config for the frozen product acceptance checks under
 * `scripts/acceptance/checks/`. Kept separate from `vitest.config.ts` so the
 * regular `pnpm test` suite and the acceptance checks stay explicitly scoped.
 */
export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    globals: true,
    pool: "threads",
    setupFiles: ["./src/test/setup.ts"],
    include: ["scripts/acceptance/checks/**/*.check.{ts,tsx}"],
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
