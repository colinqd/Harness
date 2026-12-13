import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { HarnessError } from "../errors.js";

export const PERMISSIONS_FILE = [".harness", "permissions.json"] as const;

const rulesSchema = z.object({
  allow: z.array(z.string().min(1)).default([]),
  deny: z.array(z.string().min(1)).default([]),
});

export interface ToolRules {
  allow: string[];
  deny: string[];
}

/** `.harness/permissions.json`: `{ "allow": ["mcp__github__*"], "deny": ["mcp__evil__*"] }` */
export function loadToolRules(workspace: string): ToolRules {
  const path = join(workspace, ...PERMISSIONS_FILE);
  if (!existsSync(path)) return { allow: [], deny: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    throw new HarnessError(
      `${PERMISSIONS_FILE.join("/")} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      "permissions_invalid",
    );
  }
  const parsed = rulesSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ");
    throw new HarnessError(`${PERMISSIONS_FILE.join("/")} is invalid: ${details}`, "permissions_invalid");
  }
  return parsed.data;
}

/**
 * `bash` matches exactly; `mcp__github__*` matches every tool under that server.
 * Longest matching pattern wins inside a list only in the sense of "first match",
 * which is why deny is checked before allow.
 */
export function matchesToolRule(name: string, pattern: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith("*")) return name.startsWith(pattern.slice(0, -1));
  return name === pattern;
}

export function ruleFor(name: string, patterns: string[]): string | undefined {
  return patterns.find((pattern) => matchesToolRule(name, pattern));
}
