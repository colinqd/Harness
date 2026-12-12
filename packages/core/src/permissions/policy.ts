import type { ToolDefinition } from "../types.js";
import type { ApprovalMode } from "../config.js";
import { inspectBashCommand } from "../tools/bash-guard.js";
import { resolveWorkspacePath } from "../tools/path.js";
import { PathEscapeError } from "../errors.js";

export type PermissionDecision = "allow" | "ask" | "deny";

export interface PermissionRequest {
  tool: ToolDefinition<unknown>;
  input: unknown;
  workspace: string;
}

export interface PolicyVerdict {
  decision: PermissionDecision;
  reason: string;
  ruleId?: string;
}

export interface PermissionPolicy {
  evaluate(request: PermissionRequest): PolicyVerdict | Promise<PolicyVerdict>;
}

export interface PolicyOptions {
  mode: ApprovalMode;
}

const PATH_TOOLS = new Set(["read", "write", "edit", "list", "glob"]);

const SENSITIVE_PATH_PATTERNS: RegExp[] = [
  /(^|[\\/])\.env(\.(local|development|production|test))?$/i,
  /(^|[\\/])\.ssh([\\/]|$)/i,
  /(^|[\\/])\.aws([\\/]|$)/i,
  /(^|[\\/])id_(rsa|ed25519)(\.pub)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /(^|[\\/])\.npmrc$/i,
  /(^|[\\/])\.git-credentials$/i,
];

const SENSITIVE_COMMAND =
  /(\.env\b(?!\.(example|sample|template))|\.ssh[\\/]|\.aws[\\/]|id_rsa|id_ed25519|\.npmrc|\.git-credentials)/i;

/** Credential material must not enter the transcript, even when it lives inside the workspace. */
export function isSensitivePath(target: string): boolean {
  return SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(target));
}

export function isSensitiveCommand(command: string): boolean {
  return SENSITIVE_COMMAND.test(command);
}

export function createDefaultPolicy(options: PolicyOptions): PermissionPolicy {
  return {
    evaluate(request) {
      const { tool, input, workspace } = request;

      if (tool.name === "bash") {
        const command = typeof (input as { command?: unknown }).command === "string"
          ? (input as { command: string }).command
          : "";
        const check = inspectBashCommand(command, workspace);
        if (!check.ok) {
          return { decision: "deny", reason: `bash guard: ${check.reason ?? "rejected"}`, ruleId: "bash.guard" };
        }
        if (SENSITIVE_COMMAND.test(command)) {
          return { decision: "deny", reason: "credential path reference is not allowed in bash", ruleId: "credential.command" };
        }
      }

      if (PATH_TOOLS.has(tool.name)) {
        const path = (input as { path?: unknown }).path;
        if (typeof path === "string") {
          try {
            const target = resolveWorkspacePath(workspace, path);
            if (tool.name === "read" && isSensitivePath(target)) {
              return { decision: "deny", reason: "reading credential files is not allowed", ruleId: "credential.read" };
            }
          } catch (error) {
            if (error instanceof PathEscapeError) {
              return { decision: "deny", reason: "path escapes workspace root", ruleId: "path.escape" };
            }
            throw error;
          }
        }
      }

      if (options.mode === "allow") {
        return { decision: "allow", reason: "approval mode allow", ruleId: "mode.allow" };
      }
      if (options.mode === "deny") {
        return tool.risk === "low"
          ? { decision: "allow", reason: "read-only tool", ruleId: "mode.deny.read-only" }
          : { decision: "deny", reason: `approval mode deny (${tool.risk} risk)`, ruleId: "mode.deny.risk" };
      }

      return tool.risk === "low"
        ? { decision: "allow", reason: "read-only tool", ruleId: "risk.low" }
        : { decision: "ask", reason: `${tool.risk} risk tool requires approval`, ruleId: `risk.${tool.risk}` };
    },
  };
}
