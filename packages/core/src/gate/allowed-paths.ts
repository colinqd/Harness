/**
 * `allowedPaths`: where a branch may touch, checked before the gate merges it.
 *
 * A green test suite says nothing about what the branch added. A real run left
 * `_tmp_check.mjs` and `tests/_peek.mjs` behind and the gate fast-forwarded them
 * into main, because "all checks passed" was the only question anyone asked. This
 * turns "which files does this change" into part of the gate.
 *
 * Glob semantics are deliberately small: `**` crosses directories, `*` and `?` do
 * not, and a pattern matches the whole path. `src/**` covers `src/a/b.js` and not
 * `srcx/a.js`; `src/*` does not cover `src/a/b.js`. Nothing else is supported,
 * because a matcher nobody can read is not a policy.
 */

export function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        // `**/` also matches zero directories: `src/**/x.js` covers `src/x.js`.
        if (pattern[index + 2] === "/") {
          source += "(?:.*/)?";
          index += 2;
        } else {
          source += ".*";
          index += 1;
        }
        continue;
      }
      source += "[^/]*";
      continue;
    }
    if (char === "?") {
      source += "[^/]";
      continue;
    }
    source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

/** Paths in reports are git's (forward slashes); accept Windows separators too. */
export function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function matchesAllowedPath(path: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) return true;
  const normalized = normalizePath(path);
  return patterns.some((pattern) => globToRegExp(normalizePath(pattern)).test(normalized));
}

/** Root-level scratch files: a leading `_` or a `tmp` prefix, never anything else. */
export function isScratchPath(path: string): boolean {
  const normalized = normalizePath(path);
  const name = normalized.includes("/") ? undefined : normalized;
  if (name === undefined) return false;
  return name.startsWith("_") || /^tmp/i.test(name);
}

export interface PathViolation {
  path: string;
  commit?: string;
  subject?: string;
}

export interface AllowedPathsReport {
  ok: boolean;
  violations: PathViolation[];
}

export function checkAllowedPaths(
  changed: readonly (string | PathViolation)[],
  patterns: readonly string[],
): AllowedPathsReport {
  const violations: PathViolation[] = [];
  for (const entry of changed) {
    const file = typeof entry === "string" ? { path: entry } : entry;
    if (matchesAllowedPath(file.path, patterns)) continue;
    violations.push(file);
  }
  return { ok: violations.length === 0, violations };
}

/**
 * The built-in minimum the gate enforces even when nobody configured anything:
 * a branch must not carry repository-root scratch into main.
 *
 * Narrow on purpose. It only looks at the repository root (a `_x.js` inside
 * `src/` is somebody's file, not litter), plus scratch extensions inside
 * `.harness/` outside `.harness/tmp/` — a skills or hooks file is normal there, a
 * `.log` or `_draft.json` next to it is not. Anything wider would start refusing
 * legitimate work, and a rule people turn off protects nobody.
 */
const SCRATCH_EXTENSIONS = /\.(?:tmp|log|bak|orig)$/i;

export function builtinScratchRule(path: string): string | undefined {
  const normalized = normalizePath(path);
  const name = normalized.slice(normalized.lastIndexOf("/") + 1);
  const atRoot = !normalized.includes("/");
  if (atRoot) {
    if (name.startsWith("_") || /^tmp/i.test(name) || SCRATCH_EXTENSIONS.test(name)) {
      return "built-in rule: repo-root scratch file";
    }
    return undefined;
  }
  if (normalized.startsWith(".harness/") && !normalized.startsWith(".harness/tmp/")) {
    if (name.startsWith("_") || SCRATCH_EXTENSIONS.test(name)) {
      return "built-in rule: scratch file outside .harness/tmp/";
    }
  }
  return undefined;
}
