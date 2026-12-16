export interface GateCheck {
  name: string;
  command: string;
}

export interface GateCheckResult {
  name: string;
  ok: boolean;
  exitCode: number | null;
  output?: string;
}

export interface GateCheckSummary {
  ok: boolean;
  results: GateCheckResult[];
}

export interface GateChangedFile {
  path: string;
  /** Commit that introduced the path on the branch, when the adapter can say. */
  commit?: string;
  subject?: string;
}

export interface GatePathOrigin {
  commit: string;
  subject?: string;
}

export interface GateOpenResult {
  branch: string;
  base: string;
  sha: string;
}

export interface GateApproval {
  id: string;
  branch: string;
  sha: string;
  approver: string;
  approvedAt: string;
  expiresAt: string;
  /** GitHub adapter: true when the approval was also recorded as a PR comment. */
  commented?: boolean;
  pullRequestUrl?: string;
}

export interface GateMergeInput {
  branch: string;
  base: string;
  sha: string;
}

export interface GateMergeResult {
  branch: string;
  base: string;
  sha: string;
}

export interface GateApproveInput {
  branch: string;
  sha: string;
  approver: string;
  ttlSeconds: number;
}

/**
 * Pluggable remote: the gate never shells out to a provider directly.
 * Each method may be synchronous (local git) or async (GitHub REST).
 */
export interface GateRemote {
  readonly kind: string;
  open(input: { branch: string; base: string }): GateOpenResult | Promise<GateOpenResult>;
  checks(input: { branch: string; sha: string }): Promise<GateCheckSummary>;
  approve(input: GateApproveInput): GateApproval | Promise<GateApproval>;
  merge(input: GateMergeInput): GateMergeResult | Promise<GateMergeResult>;
  /** Paths this branch changes relative to base; needed to enforce allowedPaths. */
  changedFiles?(
    input: { branch: string; base: string },
  ): Array<string | GateChangedFile> | Promise<Array<string | GateChangedFile>>;
  /** Which commit on this branch touched `path`; asked only when explaining a refusal. */
  pathOrigin?(
    input: { branch: string; base: string; path: string },
  ): GatePathOrigin | undefined | Promise<GatePathOrigin | undefined>;
  close(input: { branch: string; reason: string }): void | Promise<void>;
}

export interface GateMergedRecord {
  branch: string;
  base: string;
  sha: string;
  approver: string;
  approvedAt: string;
  checks: Array<{ name: string; ok: boolean }>;
}
