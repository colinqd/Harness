import { existsSync, readFileSync, statSync } from "node:fs";
import { z } from "zod";
import type { ToolDefinition } from "../../types.js";
import { detectEol, normalizeEol } from "../eol.js";
import { resolveToolPath, toDisplayPath } from "../path.js";

const input = z.object({
  path: z.string().describe("File path relative to the workspace root"),
  offset: z.number().int().min(1).optional().describe("1-based first line to read"),
  limit: z.number().int().min(1).max(2_000).optional().describe("Maximum number of lines to read"),
});

export type ReadInput = z.infer<typeof input>;

export const readTool: ToolDefinition<ReadInput> = {
  name: "read",
  description: "Read a UTF-8 text file inside the workspace. Returns numbered lines when a range is requested.",
  inputSchema: input,
  risk: "low",
  capabilities: ["fs.read"],
  idempotent: true,
  async execute(args, ctx) {
    const target = resolveToolPath(ctx.workspace, args.path, ctx.safetyMode);
    if (!existsSync(target)) return { content: `file not found: ${args.path}`, isError: true };
    const stat = statSync(target);
    if (stat.isDirectory())
      return {
        content: `not a file (directory): ${args.path} — use list or glob to look inside a directory`,
        isError: true,
      };
    if (stat.size > 5 * 1024 * 1024) return { content: `file is too large (${stat.size} bytes, limit 5 MiB)`, isError: true };

    const raw = readFileSync(target, "utf8");
    if (raw.slice(0, 8_192).includes("\0")) {
      return { content: `binary file not supported: ${args.path}`, isError: true };
    }
    if (raw === "") return { content: "(empty file)" };

    // The model reads LF; the file's own ending goes into metadata so an edit can
    // put it back.
    const originalEol = detectEol(raw);
    const lines = normalizeEol(raw).split("\n");
    const hasTrailingNewline = raw.endsWith("\n");
    if (hasTrailingNewline) lines.pop();
    const start = (args.offset ?? 1) - 1;
    if (start >= lines.length) {
      return { content: `offset ${args.offset} is past the end of ${args.path} (${lines.length} lines)`, isError: true };
    }
    const end = Math.min(lines.length, start + (args.limit ?? lines.length));
    const selected = lines.slice(start, end);
    const numbered = selected.map((line, index) => `${String(start + index + 1).padStart(5)}\t${line}`);
    const suffix = end < lines.length ? `\n[showing lines ${start + 1}-${end} of ${lines.length}]` : "";
    return {
      content: `${numbered.join("\n")}${suffix}`,
      metadata: { path: toDisplayPath(ctx.workspace, target), lines: lines.length, originalEol: originalEol ?? null },
    };
  },
};
