import fs from "node:fs";
import path from "node:path";
import type { FileOperation } from "../types.js";
import { evaluateScope, normalizePosixPath } from "./scope.js";

export interface ApplyOperationsOptions {
  worktreePath: string;
  operations: FileOperation[];
  allowedPaths: string[];
  forbiddenPaths?: string[];
  /** When true, rejects out-of-scope edits before touching disk. */
  enforceScopePreWrite?: boolean;
}

export function applyFileOperations(opts: ApplyOperationsOptions): string[] {
  const applied: string[] = [];
  const rootResolved = path.resolve(opts.worktreePath);

  for (const op of opts.operations) {
    const rel = normalizePosixPath(op.path);
    if (!rel || rel.startsWith("..") || rel.includes("/../") || path.isAbsolute(op.path)) {
      throw new Error(`Refused unsafe file operation path: '${op.path}'`);
    }
    const targetFull = path.resolve(rootResolved, rel);
    if (!targetFull.startsWith(rootResolved + path.sep) && targetFull !== rootResolved) {
      throw new Error(`Path escapes worktree root: '${op.path}'`);
    }

    if (opts.enforceScopePreWrite !== false) {
      const check = evaluateScope([rel], opts.allowedPaths, opts.forbiddenPaths);
      if (!check.ok) {
        const first = check.violations[0]!;
        throw new Error(`Pre-write scope violation on '${first.path}': ${first.reason}`);
      }
    }

    if (op.action === "write") {
      fs.mkdirSync(path.dirname(targetFull), { recursive: true });
      fs.writeFileSync(targetFull, op.content ?? "", "utf8");
      applied.push(`write:${rel}`);
    } else if (op.action === "replace") {
      if (!fs.existsSync(targetFull)) {
        throw new Error(`Cannot replace in non-existent file '${rel}'`);
      }
      const existing = fs.readFileSync(targetFull, "utf8");
      if (!op.target || !existing.includes(op.target)) {
        throw new Error(`Target snippet not found in '${rel}'`);
      }
      const next = existing.replace(op.target, op.replacement ?? "");
      fs.writeFileSync(targetFull, next, "utf8");
      applied.push(`replace:${rel}`);
    } else if (op.action === "delete") {
      if (fs.existsSync(targetFull)) {
        fs.unlinkSync(targetFull);
      }
      applied.push(`delete:${rel}`);
    } else {
      throw new Error(`Unknown file operation action '${String((op as FileOperation).action)}'`);
    }
  }

  return applied;
}
