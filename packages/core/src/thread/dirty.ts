/**
 * What a run left behind: untracked files that were not there when it started.
 *
 * A model that finishes the job often forgets a scratch file. That is not a
 * failure, but it is not nothing either: the person who reads "done" deserves to
 * know the workspace gained files. This module only reports - nothing is deleted,
 * because deleting what an agent wrote is a destructive act nobody asked for.
 *
 * Each file carries where it came from. `write`/`edit` output is the run doing its
 * job (the task's own files are unsaved, not dirty); a file that appeared while
 * only the shell ran is the shape worth looking at twice.
 */
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";

export type UntrackedOrigin = "write" | "edit" | "shell" | "unknown";

/** A path git reported as untracked, with the size on disk right now. */
export interface UntrackedPath {
  /** Path relative to the workspace, as git printed it. */
  path: string;
  bytes: number;
}

export interface UntrackedFile extends UntrackedPath {
  origin: UntrackedOrigin;
}

function gitStatus(workspace: string): string | undefined {
  // -uall, not the default: git collapses a brand-new directory into "dir/", which
  // hides the file a person would want to look at (and its size).
  const result = spawnSync("git", ["status", "--porcelain", "-uall"], {
    cwd: workspace,
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
  if (result.error || result.status !== 0 || typeof result.stdout !== "string") return undefined;
  return result.stdout;
}

function unquote(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const body = raw.slice(1, -1);
  return body.replace(/\\(["\\])/g, "$1").replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)));
}

/** `undefined` when the workspace is not a git work tree: there is nothing to compare. */
export function listUntrackedFiles(workspace: string): UntrackedPath[] | undefined {
  const output = gitStatus(workspace);
  if (output === undefined) return undefined;
  const files: UntrackedPath[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.startsWith("?? ")) continue;
    const path = unquote(line.slice(3).trim());
    const stat = statSync(join(workspace, path), { throwIfNoEntry: false });
    files.push({ path, bytes: stat?.isFile() ? stat.size : 0 });
  }
  return files;
}

/** Files present after the run that were not there before it started. */
export function newUntrackedFiles(
  before: readonly UntrackedPath[] | undefined,
  after: readonly UntrackedPath[] | undefined,
): UntrackedPath[] {
  if (before === undefined || after === undefined) return [];
  const known = new Set(before.map((file) => file.path));
  return after.filter((file) => !known.has(file.path));
}

/** Files a person should look at, i.e. the ones no file tool admits to writing. */
export function surprisingFiles(files: readonly UntrackedFile[]): UntrackedFile[] {
  return files.filter((file) => file.origin === "shell" || file.origin === "unknown");
}

/**
 * One line for a person, split by origin so the task's own files are not libel:
 * `2 written by tools (a, b) · 0 left by shell`.
 */
export function describeUntracked(files: readonly UntrackedFile[]): string {
  const written = files.filter((file) => file.origin === "write" || file.origin === "edit");
  const shell = files.filter((file) => file.origin === "shell");
  const unknown = files.filter((file) => file.origin === "unknown");
  const parts = [
    `${written.length} written by tools (${written.length === 0 ? "none" : written.map((file) => file.path).join(", ")})`,
    `${shell.length} left by shell${shell.length === 0 ? "" : ` (${shell.map((file) => `${file.path} (${file.bytes} B)`).join(", ")})`}`,
  ];
  if (unknown.length > 0) {
    parts.push(`${unknown.length} of unknown origin (${unknown.map((file) => file.path).join(", ")})`);
  }
  return parts.join(" · ");
}
