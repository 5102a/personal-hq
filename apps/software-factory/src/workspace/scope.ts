export function normalizePosixPath(filePath: string): string {
  return filePath
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
}

function globToRegExp(pattern: string): RegExp {
  const normalized = normalizePosixPath(pattern);
  let regex = "^";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 3;
          continue;
        }
        regex += ".*";
        i += 2;
        continue;
      }
      regex += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      regex += "[^/]";
      i += 1;
      continue;
    }
    if ("\\.^$+{}()|[]".includes(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
    i += 1;
  }
  regex += "$";
  return new RegExp(regex);
}

export function matchesGlob(filePath: string, pattern: string): boolean {
  const normalized = normalizePosixPath(filePath);
  return globToRegExp(pattern).test(normalized);
}

export function matchesAnyGlob(filePath: string, patterns: readonly string[]): boolean {
  const normalized = normalizePosixPath(filePath);
  return patterns.some((p) => globToRegExp(p).test(normalized));
}

export interface ScopeEvaluation {
  ok: boolean;
  allowed: string[];
  violations: Array<{ path: string; reason: string }>;
}

export function evaluateScope(
  changedFiles: readonly string[],
  allowedPaths: readonly string[],
  forbiddenPaths: readonly string[] = [],
  roleWriteDirs: readonly string[] = [],
  roleDenyDirs: readonly string[] = []
): ScopeEvaluation {
  const allowed: string[] = [];
  const violations: Array<{ path: string; reason: string }> = [];

  for (const raw of changedFiles) {
    const file = normalizePosixPath(raw);
    if (!file) continue;
    if (matchesAnyGlob(file, forbiddenPaths)) {
      violations.push({ path: file, reason: "Matches WorkOrder forbiddenPaths" });
      continue;
    }
    if (roleDenyDirs.length > 0 && matchesAnyGlob(file, roleDenyDirs)) {
      violations.push({ path: file, reason: "Matches role capabilities.directories.deny" });
      continue;
    }
    if (!matchesAnyGlob(file, allowedPaths)) {
      violations.push({ path: file, reason: "Outside WorkOrder allowedPaths" });
      continue;
    }
    if (roleWriteDirs.length > 0 && !matchesAnyGlob(file, roleWriteDirs)) {
      violations.push({ path: file, reason: "Outside role capabilities.directories.write" });
      continue;
    }
    allowed.push(file);
  }

  return {
    ok: violations.length === 0,
    allowed,
    violations,
  };
}
