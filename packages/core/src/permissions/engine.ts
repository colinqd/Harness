import { noApproverReason } from "./approval.js";
import type { PolicyVerdict, PermissionPolicy, PermissionRequest } from "./policy.js";

export interface AuthorizeRequest extends PermissionRequest {
  callId: string;
  sessionId?: string;
}

export interface AuthorizeResult {
  allowed: boolean;
  decision: PolicyVerdict["decision"];
  reason: string;
  ruleId?: string;
  approver?: "policy" | "user" | "none";
  approved?: boolean;
  /** Set when an explicit grant (allowedCommands[n]) answered the ask. */
  allowedBy?: string;
  approvalTimedOut?: boolean;
}

/** An approver may say why: the audit record keeps the grant that allowed it. */
export interface ApprovalOutcome {
  approved: boolean;
  allowedBy?: string;
  /** Overrides the verdict's reason, so a refusal can name the config that fixes it. */
  reason?: string;
}

export type ApprovalHandler = (
  request: AuthorizeRequest,
  verdict: PolicyVerdict,
) => Promise<boolean | ApprovalOutcome> | boolean | ApprovalOutcome;

export interface AuditRecord extends AuthorizeResult {
  at: string;
  tool: string;
  callId: string;
  sessionId?: string;
}

export interface PermissionEngineOptions {
  policy: PermissionPolicy;
  approval?: ApprovalHandler;
  /** Maximum time an interactive approval may remain pending. Defaults to 60 seconds. */
  approvalTimeoutMs?: number;
  /** Appended to the reason when an ask has nobody to answer it. */
  noApproverHint?: string;
  /** Synchronous sink; exceptions fail closed and prevent tool execution. */
  onAudit?: (record: AuditRecord) => void;
}

export class PermissionEngine {
  constructor(private readonly options: PermissionEngineOptions) {}

  async authorize(request: AuthorizeRequest): Promise<AuthorizeResult> {
    const verdict = await this.options.policy.evaluate({
      tool: request.tool,
      input: request.input,
      workspace: request.workspace,
    });

    let result: AuthorizeResult;
    if (verdict.decision === "allow") {
      result = {
        allowed: true,
        decision: "allow",
        reason: verdict.reason,
        ...(verdict.ruleId ? { ruleId: verdict.ruleId } : {}),
        approver: "policy",
      };
    } else if (verdict.decision === "deny") {
      result = {
        allowed: false,
        decision: "deny",
        reason: verdict.reason,
        ...(verdict.ruleId ? { ruleId: verdict.ruleId } : {}),
        approver: "policy",
      };
    } else if (this.options.approval) {
      const timeoutMs = this.options.approvalTimeoutMs ?? 60_000;
      if (!Number.isFinite(timeoutMs) || timeoutMs < 1) {
        throw new Error("approvalTimeoutMs must be a positive finite number");
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        Promise.resolve().then(() => this.options.approval!(request, verdict)).then((outcome) => ({
          kind: "resolved" as const,
          ...(typeof outcome === "boolean" ? { approved: outcome } : outcome),
        })),
        new Promise<{ kind: "timeout" }>((resolve) => {
          timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
      if (outcome.kind === "timeout") {
        result = {
          allowed: false,
          decision: "ask",
          reason: `approval timed out after ${timeoutMs}ms; denied`,
          ...(verdict.ruleId ? { ruleId: verdict.ruleId } : {}),
          approver: "user",
          approved: false,
          approvalTimedOut: true,
        };
      } else {
        result = {
          allowed: outcome.approved,
          decision: "ask",
          reason: outcome.approved
            ? `approved: ${verdict.reason}`
            : `rejected: ${outcome.reason ?? verdict.reason}`,
          ...(verdict.ruleId ? { ruleId: verdict.ruleId } : {}),
          approver: "user",
          approved: outcome.approved,
          ...(outcome.allowedBy ? { allowedBy: outcome.allowedBy } : {}),
        };
      }
    } else {
      result = {
        allowed: false,
        decision: "ask",
        reason: noApproverReason(this.options.noApproverHint),
        ...(verdict.ruleId ? { ruleId: verdict.ruleId } : {}),
        approver: "none",
      };
    }

    this.options.onAudit?.({
      ...result,
      at: new Date().toISOString(),
      tool: request.tool.name,
      callId: request.callId,
      ...(request.sessionId ? { sessionId: request.sessionId } : {}),
    });
    return result;
  }
}
