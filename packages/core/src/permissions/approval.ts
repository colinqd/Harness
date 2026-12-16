import { classifyBashCommand } from "../tools/bash-classify.js";
import { matchAllowedCommand, suggestCommandPrefix } from "./allowed-commands.js";
import { checkAllowedTools, matchAllowedTool } from "./allowed-tools.js";
import type { ApprovalHandler } from "./engine.js";
import type { SafetyMode } from "./safety.js";

/**
 * Who answers the policy's `ask` verdicts.
 *
 * `interactive` is the default and the only one that involves a person: the CLI
 * asks on the terminal, and a headless run has nobody to ask — that is exactly why
 * `permission denied: approval required but no approver is available` used to be a
 * dead end for threads, crews and automations.
 */
export type ApprovalPolicy = "interactive" | "auto-read" | "auto";

export type ApprovalPolicySource = "cli" | "env" | "config" | "default";

export const APPROVAL_POLICIES: readonly ApprovalPolicy[] = ["interactive", "auto-read", "auto"];

export function isApprovalPolicy(value: unknown): value is ApprovalPolicy {
  return typeof value === "string" && (APPROVAL_POLICIES as readonly string[]).includes(value);
}

export function parseApprovalPolicy(value: string): ApprovalPolicy {
  const normalized = value.trim().toLowerCase();
  if (isApprovalPolicy(normalized)) return normalized;
  throw new Error(`invalid approval policy: ${value} (expected ${APPROVAL_POLICIES.join("|")})`);
}

/** A tool that can only observe: no writes, no process execution. */
export function isReadOnlyTool(tool: { risk: string; capabilities?: readonly string[] }): boolean {
  if (tool.risk !== "low") return false;
  const capabilities = tool.capabilities ?? [];
  return !capabilities.includes("fs.write") && !capabilities.includes("process.exec");
}

/**
 * The automatic approver, or `undefined` when a person has to answer.
 *
 * Deny verdicts never reach this function — the engine only calls the handler for
 * `ask` — so `auto` cannot unlock a denied rule, a protected path, or an escaped
 * workspace. What it can still refuse is a high-risk tool in a mode that has not
 * claimed the risk away.
 */
export function autoApprover(
  policy: ApprovalPolicy,
  safetyMode: SafetyMode,
  allowedCommands: readonly string[] = [],
  allowedTools: readonly string[] = [],
): ApprovalHandler | undefined {
  // interactive means a person is there: an explicit grant must not take the
  // decision away from them.
  if (policy === "interactive") return undefined;
  return (request, verdict) => {
    if (verdict.decision !== "ask") return false;

    const toolName = request.tool.name;
    const grantedTool = matchAllowedTool(toolName, allowedTools);
    if (grantedTool) return { approved: true, allowedBy: `allowedTools[${grantedTool.index}]` };

    if (toolName === "bash") {
      // A person wrote this exact command down; that beats the classifier for the
      // same reason `npm test` cannot be classified as read-only on its own.
      const granted = (request.input as { command?: unknown }).command;
      const match = typeof granted === "string" ? matchAllowedCommand(granted, allowedCommands) : undefined;
      if (match) return { approved: true, allowedBy: `allowedCommands[${match.index}]` };
    }

    if (isReadOnlyTool(request.tool)) return true;

    if (policy === "auto-read") {
      if (toolName === "bash") {
        // A shell command is only auto-approved when every segment is on the
        // read-only list; an unknown segment stays a refusal, never a default yes.
        const command = (request.input as { command?: unknown }).command;
        if (typeof command === "string" && classifyBashCommand(command).kind === "read-only") return true;
        // Name the exact entry: "add the command prefix" made the reader guess, and
        // a refusal nobody can act on is the same as no reason at all.
        const prefix = typeof command === "string" ? suggestCommandPrefix(command) : undefined;
        return {
          approved: false,
          reason:
            prefix === undefined
              ? `${verdict.reason}; auto-read does not run commands that compose shell syntax — split it into separate calls, or add an exact command prefix to allowedCommands`
              : `${verdict.reason}; not allowlisted — add "${prefix}" to allowedCommands to run it unattended`,
        };
      }
      return { approved: false, reason: `${verdict.reason}; auto-read only approves read-only tools — add "${toolName}" to allowedTools` };
    }

    if (request.tool.risk === "high" && safetyMode !== "permissive" && safetyMode !== "off") {
      // bash is high risk, but the way to allow one is a command prefix, not a tool
      // name: pointing a shell refusal at allowedTools sends the reader to the wrong
      // file, where nothing they write can work.
      const command = (request.input as { command?: unknown }).command;
      const prefix = toolName === "bash" && typeof command === "string" ? suggestCommandPrefix(command) : undefined;
      return {
        approved: false,
        reason:
          prefix === undefined
            ? `${verdict.reason}; add "${toolName}" to allowedTools (or run --safety permissive) to allow it unattended`
            : `${verdict.reason}; add "${prefix}" to allowedCommands (or run --safety permissive) to run it unattended`,
      };
    }
    return true;
  };
}

/** What to tell whoever hit an ask with nobody to answer it. */
export const NO_APPROVER_HINT =
  'no approver is available in this run; use --approval auto-read to approve read-only tools, --approval auto to approve every tool, or --yes';

export function noApproverReason(hint: string = NO_APPROVER_HINT): string {
  return `approval required but no approver is available — ${hint}`;
}
