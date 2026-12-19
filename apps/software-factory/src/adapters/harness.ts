import type { HarnessAdapter } from "./types.js";

/** A synchronous completion receipt does not imply a resumable host session. */
export function oneShotHarness(submitGoal: HarnessAdapter["submitGoal"]): HarnessAdapter {
  return {
    capabilities: () => ({
      submitGoal: true, resume: false, feedback: false, cancel: false, events: false,
    }),
    submitGoal,
  };
}
