/**
 * M2-05 `bench:gateway` — delegation notice, not a second gateway benchmark.
 *
 * The gateway benchmark already exists on the Software Factory side
 * (PR #75, `apps/software-factory/scripts/gateway-bench.mjs`). This script
 * only prints where it lives and how to run it; it implements no sampling,
 * no statistics and writes no report, so the two sides can never drift into
 * two different gateway baselines.
 *
 * Usage:
 *   node scripts/bench-gateway.mjs
 *
 * No shebang on purpose (see `tests/smoke/eol-guard.test.ts`).
 */

import path from "node:path";
import { pathToFileURL } from "node:url";

export const GATEWAY_BENCH_OWNER = "apps/software-factory";
export const GATEWAY_BENCH_COMMAND = "pnpm --dir apps/software-factory run bench:gateway";
export const GATEWAY_BENCH_SCRIPT = "apps/software-factory/scripts/gateway-bench.mjs";
export const GATEWAY_BENCH_PR = "https://github.com/5102a/personal-hq/pull/75";

export function gatewayDelegationNotice() {
  return {
    delegated: true,
    implementedHere: false,
    owner: GATEWAY_BENCH_OWNER,
    script: GATEWAY_BENCH_SCRIPT,
    command: GATEWAY_BENCH_COMMAND,
    pullRequest: GATEWAY_BENCH_PR,
    note: "桌面侧不实现网关基准；请在 SF 侧运行并使用其证据，本脚本不产出任何统计。",
  };
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  process.stdout.write(`${JSON.stringify(gatewayDelegationNotice(), null, 2)}\n`);
}
