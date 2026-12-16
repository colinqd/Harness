import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import type { ToolDefinition } from "../../types.js";
import { applyEol, detectEol, normalizeEol } from "../eol.js";
import { assertToolWritablePath, isProtectedSafetyTarget, resolveToolPath, toDisplayPath } from "../path.js";

const input = z.object({
  path: z.string().describe("File path relative to the workspace root"),
  content: z.string().describe("Full file content to write"),
});

export type WriteInput = z.infer<typeof input>;

export const writeTool: ToolDefinition<WriteInput> = {
  name: "write",
  description: "Create or overwrite a text file inside the workspace. Parent directories are created automatically.",
  inputSchema: input,
  risk: "medium",
  capabilities: ["fs.write"],
  idempotent: true,
  async execute(args, ctx) {
    const target = resolveToolPath(ctx.workspace, args.path, ctx.safetyMode);
    if (isProtectedSafetyTarget(ctx.workspace, target)) {
      return { content: "refusing to modify the safety config or session audit log", isError: true };
    }
    assertToolWritablePath(ctx.workspace, target, ctx.safetyMode);
    mkdirSync(dirname(target), { recursive: true });
    // Overwriting a CRLF file with LF text would rewrite every line of it, so keep
    // the ending the file already had. A new file takes what the caller sent.
    const eol = existsSync(target) ? detectEol(readFileSync(target, "utf8")) : undefined;
    const content = applyEol(normalizeEol(args.content), eol);
    writeFileSync(target, content, "utf8");
    return {
      content: `wrote ${Buffer.byteLength(content, "utf8")} bytes to ${toDisplayPath(ctx.workspace, target)}`,
      metadata: { path: toDisplayPath(ctx.workspace, target), bytes: Buffer.byteLength(content, "utf8"), eol: eol ?? null },
    };
  },
};
