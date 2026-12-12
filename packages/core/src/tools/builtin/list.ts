import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { ToolDefinition } from "../../types.js";
import { resolveToolPath, toDisplayPath } from "../path.js";

const input = z.object({
  path: z.string().optional().describe("Directory path relative to the workspace root (default: .)"),
  limit: z.number().int().min(1).max(500).optional().describe("Maximum entries to return"),
});

export type ListInput = z.infer<typeof input>;

export const listTool: ToolDefinition<ListInput> = {
  name: "list",
  description: "List direct children of a workspace directory with type and size.",
  inputSchema: input,
  risk: "low",
  capabilities: ["fs.read"],
  idempotent: true,
  async execute(args, ctx) {
    const target = resolveToolPath(ctx.workspace, args.path ?? ".", ctx.safetyMode);
    if (!existsSync(target)) return { content: `directory not found: ${args.path ?? "."}`, isError: true };
    if (!statSync(target).isDirectory()) return { content: `not a directory: ${args.path ?? "."}`, isError: true };

    const limit = args.limit ?? 200;
    const entries = readdirSync(target, { withFileTypes: true })
      .map((entry) => {
        const full = join(target, entry.name);
        let size: number | undefined;
        try {
          size = entry.isFile() ? statSync(full).size : undefined;
        } catch {
          size = undefined;
        }
        return { name: entry.name, dir: entry.isDirectory(), size };
      })
      .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));

    const shown = entries.slice(0, limit);
    const lines = shown.map((entry) =>
      entry.dir ? `d ${entry.name}/` : `f ${entry.name}${entry.size === undefined ? "" : ` (${entry.size} B)`}`,
    );
    const header = `${entries.length} entr${entries.length === 1 ? "y" : "ies"} in ${toDisplayPath(ctx.workspace, target)}`;
    const suffix = entries.length > shown.length ? `\n[${entries.length - shown.length} more entries not shown]` : "";
    return { content: `${header}\n${lines.join("\n")}${suffix}`, metadata: { entries: entries.length } };
  },
};
