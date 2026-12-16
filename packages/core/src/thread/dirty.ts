/**
 * What a run left behind: untracked files that were not there when it started.
 *
 * A model that finishes the job often forgets a scratch file. That is not a
 * failure, but it is not nothing either: the person who reads "done" deserves to
 * know the workspace gained files. This module only reports - nothing is deleted,
 * because deleting what an agent wrote is a destructive act nobody asked for.
 */
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";

export interface UntrackedFile {
  /** Path relative to the workspace, as git printed it. */
  path: string;
  sizeBytes: number;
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
export function listUntrackedFiles(workspace: string): UntrackedFile[] | undefined {
  const output = gitStatus(workspace);
  if (output === undefined) return undefined;
  const files: UntrackedFile[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.startsWith("?? ")) continue;
    const path = unquote(line.slice(3).trim());
    const stat = statSync(join(workspace, path), { throwIfNoEntry: false });
    files.push({ path, sizeBytes: stat?.isFile() ? stat.size : 0 });
  }
  return files;
}

/** Files present after the run that were not there before it started. */
export function newUntrackedFiles(
  before: readonly UntrackedFile[] | undefined,
  after: readonly UntrackedFile[] | undefined,
): UntrackedFile[] {
  if (before === undefined || after === undefined) return [];
  const known = new Set(before.map((file) => file.path));
  return after.filter((file) => !known.has(file.path));
}

/** One line for a person: `1 untracked file: tests/x.test.js (24 B)`. */
export function describeUntracked(files: readonly UntrackedFile[]): string {
  const noun = files.length === 1 ? "untracked file" : "untracked files";
  return `${files.length} ${noun}: ${files.map((file) => `${file.path} (${file.sizeBytes} B)`).join(", ")}`;
}
