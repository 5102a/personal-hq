// Single source for how a benchmark case's external checks are sandboxed and
// timed. The offline `check` action and the in-run `run-live` WorkOrder gates
// (deterministic smoke + holdout command) both build from the case's declared
// `checkFlags` / `checkTimeoutSec`, so the two paths cannot drift.

export const DEFAULT_CHECK_TIMEOUT_SEC = 10;

// Permission-model flags for one external check process.
export function checkFlagsFor(item) {
  return ["--permission", ...(item?.checkFlags ?? [])];
}

export function checkTimeoutSecFor(item) {
  return item?.checkTimeoutSec ?? DEFAULT_CHECK_TIMEOUT_SEC;
}

function gateCommand(item, args) {
  return ["node", ...checkFlagsFor(item), ...args].join(" ");
}

// Gate definitions embedded in the run-live spec.yaml. The smoke gate runs in
// the worktree; the holdout gate runs in `<root>/holdout/<case id>` (cwd) with
// `{{worktree}}` replaced by the worktree path by the engine.
export function externalCheckGates(item, { smokePath }) {
  const timeoutSec = checkTimeoutSecFor(item);
  return {
    deterministic: {
      name: "smoke",
      command: gateCommand(item, [`--allow-fs-read="${smokePath}"`, "--allow-fs-read=src", `"${smokePath}"`, "."]),
      timeoutSec,
    },
    holdout: {
      name: "independent",
      type: "command",
      command: gateCommand(item, ["--allow-fs-read=verify.mjs", '--allow-fs-read="{{worktree}}/src"', "verify.mjs", '"{{worktree}}"']),
      redactOutputOnFailure: true,
      timeoutSec,
    },
  };
}
