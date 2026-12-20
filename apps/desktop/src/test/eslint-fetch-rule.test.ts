// @vitest-environment node
import { ESLint } from "eslint";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const DESKTOP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

async function lintSnippet(code: string): Promise<readonly { ruleId: string | null }[]> {
  const eslint = new ESLint({ cwd: DESKTOP_ROOT });
  const results = await eslint.lintText(code, {
    filePath: resolve(DESKTOP_ROOT, "src/lint-probe.ts"),
  });
  const result = results[0];
  if (result === undefined) {
    throw new Error("eslint returned no result");
  }
  return result.messages;
}

describe("renderer fetch lint constraint", () => {
  it.each([
    [
      "literal loopback URL through a variable",
      'const endpoint = "http://127.0.0.1:8765/api";\nvoid fetch(endpoint);\n',
    ],
    [
      "aliased fetch function",
      'const request = fetch;\nvoid request("http://127.0.0.1:8765/api");\n',
    ],
    ["window member access", 'void window.fetch("http://127.0.0.1:8765/api");\n'],
    ["computed window member access", 'void window["fetch"]("http://127.0.0.1:8765/api");\n'],
  ])("rejects %s", async (_name, code) => {
    const messages = await lintSnippet(code);
    expect(messages.some((message) => message.ruleId === "no-restricted-syntax")).toBe(true);
  });

  it("accepts renderer code that does not touch the network global", async () => {
    const messages = await lintSnippet('export const label = "fetch";\n');
    expect(messages.filter((message) => message.ruleId === "no-restricted-syntax")).toEqual([]);
  });
});
