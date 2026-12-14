import { join } from "node:path";

/** Where the thread and session stores live, shared by the board and its write actions. */
export function threadRoot(workspace: string): string {
  return join(workspace, ".harness", "threads");
}

export function sessionRoot(workspace: string): string {
  return join(workspace, ".harness", "sessions");
}
