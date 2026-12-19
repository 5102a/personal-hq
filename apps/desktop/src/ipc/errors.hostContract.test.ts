/// <reference types="node" />
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HOST_ERROR_CODES } from "./errors";

// Resolved through `fileURLToPath` because the jsdom test environment replaces
// the global `URL`, which Node's `fs` then refuses to read.
const RUST_SRC_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "src-tauri",
  "src",
);

/**
 * Removes `//` and `/* *\/` comments while copying string literals verbatim, so
 * a code mentioned only in a doc comment cannot enter the contract.
 */
function stripRustComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source.charAt(i);
    if (ch === '"') {
      let j = i + 1;
      while (j < source.length) {
        const c = source.charAt(j);
        if (c === "\\") {
          j += 2;
          continue;
        }
        j += 1;
        if (c === '"') {
          break;
        }
      }
      out += source.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "/" && source.charAt(i + 1) === "/") {
      while (i < source.length && source.charAt(i) !== "\n") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && source.charAt(i + 1) === "*") {
      i += 2;
      while (i < source.length && !(source.charAt(i) === "*" && source.charAt(i + 1) === "/")) {
        i += 1;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function stringLiterals(text: string): string[] {
  const literals: string[] = [];
  for (const match of text.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
    const literal = match[1];
    if (literal !== undefined && literal.length > 0) {
      literals.push(literal);
    }
  }
  return literals;
}

/** Bodies of every `fn code(&self)` match (PaError / AdProbeError / DesktopDbError). */
function codeFunctionBodies(source: string): string[] {
  const text = stripRustComments(source);
  const bodies: string[] = [];
  for (const match of text.matchAll(/fn\s+code\s*\(\s*&self\s*\)/g)) {
    const open = text.indexOf("{", (match.index ?? 0) + match[0].length);
    if (open === -1) {
      continue;
    }
    let depth = 0;
    let i = open;
    while (i < text.length) {
      const ch = text.charAt(i);
      if (ch === '"') {
        i += 1;
        while (i < text.length) {
          const c = text.charAt(i);
          if (c === "\\") {
            i += 2;
            continue;
          }
          i += 1;
          if (c === '"') {
            break;
          }
        }
        continue;
      }
      if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          bodies.push(text.slice(open, i + 1));
          break;
        }
      }
      i += 1;
    }
  }
  return bodies;
}

/**
 * Host error codes derived straight from the Rust source:
 *  - string literals of every `fn code(&self)` match body;
 *  - string literals passed to `IpcCommandError::from_code("...")`.
 */
function extractHostErrorCodes(source: string): string[] {
  const codes = new Set<string>();
  for (const body of codeFunctionBodies(source)) {
    for (const literal of stringLiterals(body)) {
      codes.add(literal);
    }
  }
  const text = stripRustComments(source);
  for (const match of text.matchAll(/from_code\s*\(\s*"([A-Za-z0-9_]+)"\s*,?\s*\)/g)) {
    const code = match[1];
    if (code !== undefined && code.length > 0) {
      codes.add(code);
    }
  }
  return [...codes].sort();
}

/** Codes in `required` that `registered` does not cover. */
function missingHostCodes(required: readonly string[], registered: readonly string[]): string[] {
  const known = new Set(registered);
  return required.filter((code) => !known.has(code)).sort();
}

function readHostRustSources(): readonly { readonly name: string; readonly source: string }[] {
  return readdirSync(RUST_SRC_DIR)
    .filter((name) => name.endsWith(".rs"))
    .sort()
    .map((name) => ({ name, source: readFileSync(join(RUST_SRC_DIR, name), "utf8") }));
}

const RUST_SOURCES = readHostRustSources();
const RUST_HOST_CODES = [
  ...new Set(RUST_SOURCES.flatMap((file) => extractHostErrorCodes(file.source))),
].sort();

describe("host error-code extraction", () => {
  it("reads the code families from every Rust error module", () => {
    expect(RUST_SOURCES.map((file) => file.name)).toEqual(
      expect.arrayContaining(["lib.rs", "pa_client.rs", "ad_probe.rs", "desktop_db.rs"]),
    );
    expect(RUST_HOST_CODES).toContain("PA_RUNTIME_INCOMPATIBLE");
    expect(RUST_HOST_CODES).toContain("AD_HUB_DESCRIPTOR_MISSING");
    expect(RUST_HOST_CODES).toContain("DESKTOP_DB_WAL_UNSUPPORTED");
    expect(RUST_HOST_CODES).toContain("DESKTOP_DB_VERSION_TOO_NEW");
    expect(RUST_HOST_CODES).toContain("IPC_WINDOW_NOT_ALLOWED");
    expect(RUST_HOST_CODES).toContain("DESKTOP_DB_DATA_DIR_UNAVAILABLE");
  });

  it("ignores codes that only appear in comments", () => {
    const source = `
      // from_code("FAKE_FROM_CODE_IN_COMMENT")
      /// mentions "FAKE_DOC_CODE" in prose
      impl X {
        pub fn code(&self) -> &'static str {
          match self { Self::A => "REAL_CODE" }
        }
      }
    `;
    expect(extractHostErrorCodes(source)).toEqual(["REAL_CODE"]);
  });

  it("also reads codes handed to from_code with a trailing comma", () => {
    const source = `
      fn guard() -> IpcCommandError {
        IpcCommandError::from_code(
          "IPC_WINDOW_NOT_ALLOWED",
        )
      }
      fn forwarded(code: &'static str) -> IpcCommandError { IpcCommandError::from_code(code) }
    `;
    expect(extractHostErrorCodes(source)).toEqual(["IPC_WINDOW_NOT_ALLOWED"]);
  });
});

describe("renderer error registry vs Rust host", () => {
  it("registers every code the Rust host can emit", () => {
    expect(missingHostCodes(RUST_HOST_CODES, HOST_ERROR_CODES)).toEqual([]);
  });

  it("registers no host code the Rust source does not back", () => {
    expect(missingHostCodes(HOST_ERROR_CODES, RUST_HOST_CODES)).toEqual([]);
  });

  it("would have caught DESKTOP_DB_WAL_UNSUPPORTED before it was registered", () => {
    const preFixContract = HOST_ERROR_CODES.filter((code) => code !== "DESKTOP_DB_WAL_UNSUPPORTED");
    expect(missingHostCodes(RUST_HOST_CODES, preFixContract)).toEqual([
      "DESKTOP_DB_WAL_UNSUPPORTED",
    ]);
  });

  it("flags unregistered codes in a synthetic Rust module (drift regression)", () => {
    const synthetic = `
      impl DesktopDbError {
        pub fn code(&self) -> &'static str {
          match self {
            Self::WalUnsupported => "DESKTOP_DB_WAL_UNSUPPORTED",
            Self::FutureVariant => "DESKTOP_DB_FUTURE_UNREGISTERED",
          }
        }
      }
      fn raise() -> IpcCommandError {
        IpcCommandError::from_code("IPC_NEW_DIRECT_CODE")
      }
    `;
    const extracted = extractHostErrorCodes(synthetic);
    expect(extracted).toEqual([
      "DESKTOP_DB_FUTURE_UNREGISTERED",
      "DESKTOP_DB_WAL_UNSUPPORTED",
      "IPC_NEW_DIRECT_CODE",
    ]);
    expect(missingHostCodes(extracted, HOST_ERROR_CODES)).toEqual([
      "DESKTOP_DB_FUTURE_UNREGISTERED",
      "IPC_NEW_DIRECT_CODE",
    ]);
  });
});
