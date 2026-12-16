import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import type { ToolDefinition } from "../../types.js";
import { applyEol, detectEol, normalizeEol } from "../eol.js";
import { isProtectedSafetyTarget, resolveToolPath, toDisplayPath } from "../path.js";

const input = z.object({
  path: z.string().describe("File path relative to the workspace root"),
  old_string: z.string().min(1).describe("Exact text to replace"),
  new_string: z.string().describe("Replacement text"),
  replace_all: z.boolean().optional().describe("Replace every occurrence (default: require exactly one)"),
});

export type EditInput = z.infer<typeof input>;

export const editTool: ToolDefinition<EditInput> = {
  name: "edit",
  description:
    "Replace an exact string in a workspace file. Fails when old_string is missing or ambiguous, unless replace_all is true.",
  inputSchema: input,
  risk: "medium",
  capabilities: ["fs.read", "fs.write"],
  idempotent: false,
  async execute(args, ctx) {
    const target = resolveToolPath(ctx.workspace, args.path, ctx.safetyMode);
    if (isProtectedSafetyTarget(ctx.workspace, target)) {
      return { content: "refusing to modify the safety config or session audit log", isError: true };
    }
    let raw: string;
    try {
      raw = readFileSync(target, "utf8");
    } catch {
      return { content: `file not found: ${args.path}`, isError: true };
    }

    // A CRLF checkout and an LF old_string describe the same edit: compare
    // normalized text, then write the file back in the ending it already had.
    const eol = detectEol(raw);
    const haystack = normalizeEol(raw);
    const oldString = normalizeEol(args.old_string);
    const newString = normalizeEol(args.new_string);

    const occurrences = haystack.split(oldString).length - 1;
    if (occurrences === 0) {
      return { content: `old_string not found in ${args.path}`, isError: true };
    }
    if (occurrences > 1 && !args.replace_all) {
      return {
        content: `old_string matches ${occurrences} times in ${args.path}; add more context or set replace_all=true`,
        isError: true,
      };
    }

    const replaced = args.replace_all ? haystack.split(oldString).join(newString) : haystack.replace(oldString, newString);
    writeFileSync(target, applyEol(replaced, eol), "utf8");
    return {
      content: `replaced ${occurrences} occurrence(s) in ${toDisplayPath(ctx.workspace, target)}`,
      metadata: { path: toDisplayPath(ctx.workspace, target), occurrences, eol: eol ?? null },
    };
  },
};
