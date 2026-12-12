import type { PolicyVerdict, PermissionPolicy, PermissionRequest } from "./policy.js";

export interface AuthorizeRequest extends PermissionRequest {
  callId: string;
}

export interface AuthorizeResult {
  allowed: boolean;
  decision: PolicyVerdict["decision"];
  reason: string;
  ruleId?: string;
  approver?: "policy" | "user" | "none";
  approved?: boolean;
}

export type ApprovalHandler = (
  request: AuthorizeRequest,
  verdict: PolicyVerdict,
) => Promise<boolean> | boolean;

export interface AuditRecord extends AuthorizeResult {
  at: string;
  tool: string;
  callId: string;
}

export interface PermissionEngineOptions {
  policy: PermissionPolicy;
  approval?: ApprovalHandler;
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
      const approved = await this.options.approval(request, verdict);
      result = {
        allowed: approved,
        decision: "ask",
        reason: approved ? `approved: ${verdict.reason}` : `rejected: ${verdict.reason}`,
        ...(verdict.ruleId ? { ruleId: verdict.ruleId } : {}),
        approver: "user",
        approved,
      };
    } else {
      result = {
        allowed: false,
        decision: "ask",
        reason: "approval required but no approver is available",
        ...(verdict.ruleId ? { ruleId: verdict.ruleId } : {}),
        approver: "none",
      };
    }

    this.options.onAudit?.({
      ...result,
      at: new Date().toISOString(),
      tool: request.tool.name,
      callId: request.callId,
    });
    return result;
  }
}
