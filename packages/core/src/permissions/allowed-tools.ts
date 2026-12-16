/**
 * Explicit tool grants from `.harness/config.json`:
 *
 *   "allowedTools": ["spawn_subagent", "spawn_crew_thread", "mcp__github__search"]
 *
 * Same contract as `allowedCommands`: an exact name, written by a person, for a
 * tool that must be usable when nobody is at the terminal. No globs and no
 * prefixes — `-` and `__` are part of the name, and `spawn_subagent` must not
 * silently become `spawn_*`.
 *
 * Putting a delegating tool here is a real decision: `spawn_subagent` in this list
 * means "unattended runs may spawn as much work as they like". The template keeps
 * the array empty and says so in a comment.
 */
export interface AllowedToolMatch {
  index: number;
  entry: string;
}

export function matchAllowedTool(toolName: string, allowed: readonly string[] | undefined): AllowedToolMatch | undefined {
  if (!allowed || allowed.length === 0) return undefined;
  const name = toolName.trim();
  if (name === "") return undefined;
  const index = allowed.findIndex((entry) => entry.trim() === name);
  return index < 0 ? undefined : { index, entry: allowed[index]!.trim() };
}

/**
 * Names in the list that no tool answers to. A typo here is a silent hole: the
 * run keeps asking for approval while the config claims otherwise, so the CLI
 * warns instead of failing (an unknown name may also be an MCP tool from a server
 * that is not attached in this invocation).
 */
export function checkAllowedTools(allowed: readonly string[] | undefined, known: readonly string[]): string[] {
  if (!allowed || allowed.length === 0) return [];
  const names = new Set(known.map((name) => name.trim()));
  return allowed.map((entry) => entry.trim()).filter((entry) => entry !== "" && !names.has(entry));
}

/** Names that come from servers/plugins cannot be checked ahead of time. */
export function isExternalToolName(name: string): boolean {
  return name.startsWith("mcp__") || name.startsWith("plugin__");
}
