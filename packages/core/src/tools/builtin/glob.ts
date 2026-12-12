import { existsSync, globSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import type { ToolDefinition } from "../../types.js";
import { resolveToolPath, toDisplayPath } from "../path.js";

const input = z.object({
  pattern: z.string().min(1).describe("Glob pattern such as **/*.ts or src/**/*.test.ts"),
  path: z.string().optional().describe("Directory to search from, relative to the workspace root (default: .)"),
  limit: z.number().int().min(1).max(1_000).optional(),
});

export type GlobInput = z.infer<typeof input>;

export const globTool: ToolDefinition<GlobInput> = {
  name: "glob",
  description: "Find files and directories by glob pattern inside the workspace. Ignores node_modules, .git and .harness.",
  inputSchema: input,
  risk: "low",
  capabilities: ["fs.read"],
  idempotent: true,
  async execute(args, ctx) {
    if (ctx.safetyMode !== "off" && (args.pattern.startsWith("/") || args.pattern.includes("..") || /^[A-Za-z]:/.test(args.pattern))) {
      return { content: `invalid glob pattern (must stay inside the workspace): ${args.pattern}`, isError: true };
    }
    const base = resolveToolPath(ctx.workspace, args.path ?? ".", ctx.safetyMode);
    if (!existsSync(base) || !statSync(base).isDirectory()) {
      return { content: `directory not found: ${args.path ?? "."}`, isError: true };
    }

    const matches = globSync(args.pattern, {
      cwd: base,
      exclude: ["node_modules/**", ".git/**", ".harness/**"],
    }).sort();
    const limit = args.limit ?? 500;
    const shown = matches.slice(0, limit);
    const lines = shown.map((match) => {
      const absolute = resolve(base, match);
      const suffix = existsSync(absolute) && statSync(absolute).isDirectory() ? "/" : "";
      return `${toDisplayPath(ctx.workspace, absolute)}${suffix}`;
    });
    if (lines.length === 0) return { content: `no matches for ${args.pattern} under ${args.path ?? "."}` };
    const suffix = matches.length > shown.length ? `\n[${matches.length - shown.length} more matches not shown]` : "";
    return { content: `${lines.join("\n")}${suffix}`, metadata: { matches: matches.length } };
  },
};
