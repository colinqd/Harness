import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { PathEscapeError } from "../errors.js";

export function normalizeWorkspace(workspace: string): string {
  const absolute = resolve(workspace);
  return existsSync(absolute) ? realpathSync.native(absolute) : absolute;
}

export function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  const first = rel.split(sep)[0];
  return first !== "..";
}

function assertInside(root: string, target: string): void {
  if (!isInside(root, target)) throw new PathEscapeError(target);
  if (!existsSync(target)) return;
  const realTarget = realpathSync.native(target);
  if (!isInside(realpathSync.native(root), realTarget)) throw new PathEscapeError(target);
}

/**
 * Resolve a user supplied path against the workspace root and refuse to leave it.
 * Absolute paths are accepted only when they already point inside the workspace.
 */
export function resolveWorkspacePath(workspace: string, input: string): string {
  if (input.includes("\0")) throw new PathEscapeError(input);
  const root = normalizeWorkspace(workspace);
  const target = resolve(root, input);
  assertInside(root, target);
  return target;
}

/** Parent directories are created lazily, so verify the nearest existing ancestor too. */
export function assertWritablePath(workspace: string, target: string): void {
  const root = normalizeWorkspace(workspace);
  let probe = target;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  assertInside(root, probe);
  if (existsSync(target) && statSync(target).isDirectory()) {
    throw new PathEscapeError(`target is a directory: ${target}`);
  }
}

export function toDisplayPath(workspace: string, target: string): string {
  const root = normalizeWorkspace(workspace);
  const rel = relative(root, target);
  return (rel === "" ? "." : rel).split(sep).join("/");
}

export function joinInside(workspace: string, ...parts: string[]): string {
  const target = resolve(join(workspace, ...parts));
  if (!isInside(normalizeWorkspace(workspace), target)) throw new PathEscapeError(target);
  return target;
}
