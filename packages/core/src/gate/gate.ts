import { HarnessError } from "../errors.js";
import type { Session } from "../session/store.js";
import type {
  GateApproval,
  GateCheckSummary,
  GateMergeResult,
  GateMergedRecord,
  GateOpenResult,
  GateRemote,
} from "./types.js";

export interface ChangeGateOptions {
  remote: GateRemote;
  session?: Session;
  now?: () => Date;
  approvalTtlSeconds?: number;
}

const DEFAULT_APPROVAL_TTL_SECONDS = 15 * 60;

/**
 * Branch -> checks -> human approval token -> fast-forward merge.
 * The gate refuses unless head sha matches the approval, checks are green and the token is live.
 */
export class ChangeGate {
  private readonly remote: GateRemote;
  private session?: Session;
  private readonly now: () => Date;
  private readonly approvalTtlSeconds: number;
  private readonly approvals = new Map<string, GateApproval>();
  private readonly merged: GateMergedRecord[] = [];

  constructor(options: ChangeGateOptions) {
    this.remote = options.remote;
    this.session = options.session;
    this.now = options.now ?? (() => new Date());
    this.approvalTtlSeconds = options.approvalTtlSeconds ?? DEFAULT_APPROVAL_TTL_SECONDS;
  }

  /** Rebuild approval tokens from gate_approved events in a session log. */
  recover(session: Session): number {
    this.session = session;
    let restored = 0;
    for (const event of session.events) {
      if (event.type !== "gate_approved") continue;
      this.approvals.set(event.branch, {
        id: `gate-recovered-${restored + 1}`,
        branch: event.branch,
        sha: event.sha,
        approver: event.approver,
        approvedAt: event.approvedAt,
        expiresAt: event.expiresAt,
      });
      restored += 1;
    }
    return restored;
  }

  get kind(): string {
    return this.remote.kind;
  }

  get history(): readonly GateMergedRecord[] {
    return this.merged;
  }

  async open(input: { branch: string; base: string }): Promise<GateOpenResult> {
    return await this.remote.open(input);
  }

  async check(input: { branch: string; base: string }): Promise<GateCheckSummary> {
    const opened = await this.remote.open(input);
    return await this.remote.checks({ branch: opened.branch, sha: opened.sha });
  }

  async approve(input: {
    branch: string;
    sha: string;
    approver: string;
    ttlSeconds?: number;
  }): Promise<GateApproval> {
    if (input.approver.trim() === "") {
      throw new HarnessError("invalid approval: approver must not be empty", "gate_not_approved");
    }
    const approval = await this.remote.approve({
      branch: input.branch,
      sha: input.sha,
      approver: input.approver,
      ttlSeconds: input.ttlSeconds ?? this.approvalTtlSeconds,
    });
    this.approvals.set(input.branch, approval);
    this.session?.append({
      type: "gate_approved",
      branch: approval.branch,
      sha: approval.sha,
      approver: approval.approver,
      approvedAt: approval.approvedAt,
      expiresAt: approval.expiresAt,
    });
    return approval;
  }

  async merge(input: { branch: string; base: string }): Promise<GateMergeResult> {
    const approval = this.approvals.get(input.branch);
    if (!approval) {
      throw new HarnessError(
        `branch ${input.branch} has no approval token; run the gate approve step first`,
        "gate_not_approved",
      );
    }
    if (Date.parse(approval.expiresAt) <= this.now().getTime()) {
      throw new HarnessError(
        `approval for ${input.branch} expired at ${approval.expiresAt}; approve again`,
        "gate_approval_expired",
      );
    }
    const opened = await this.remote.open(input);
    if (opened.sha !== approval.sha) {
      throw new HarnessError(
        `branch ${input.branch} is at ${opened.sha}, approval was for ${approval.sha}`,
        "gate_sha_mismatch",
      );
    }
    const checks = await this.remote.checks({ branch: input.branch, sha: opened.sha });
    if (!checks.ok) {
      const failed = checks.results.filter((result) => !result.ok).map((result) => result.name);
      throw new HarnessError(
        `checks failed for ${input.branch}: ${failed.join(", ")}`,
        "gate_checks_failed",
      );
    }
    const merged = await this.remote.merge({ branch: input.branch, base: input.base, sha: opened.sha });
    const record: GateMergedRecord = {
      branch: merged.branch,
      base: merged.base,
      sha: merged.sha,
      approver: approval.approver,
      approvedAt: approval.approvedAt,
      checks: checks.results.map((result) => ({ name: result.name, ok: result.ok })),
    };
    this.merged.push(record);
    this.approvals.delete(input.branch);
    this.session?.append({
      type: "gate_merged",
      branch: record.branch,
      base: record.base,
      sha: record.sha,
      approver: record.approver,
      approvedAt: record.approvedAt,
      checks: record.checks,
    });
    return merged;
  }

  async close(branch: string, reason: string): Promise<void> {
    this.approvals.delete(branch);
    await this.remote.close({ branch, reason });
  }
}
