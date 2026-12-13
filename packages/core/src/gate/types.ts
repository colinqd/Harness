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

/** Pluggable remote: the gate never shells out to a provider directly. */
export interface GateRemote {
  readonly kind: string;
  open(input: { branch: string; base: string }): GateOpenResult;
  checks(input: { branch: string; sha: string }): Promise<GateCheckSummary>;
  approve(input: GateApproveInput): GateApproval;
  merge(input: GateMergeInput): GateMergeResult;
  close(input: { branch: string; reason: string }): void;
}

export interface GateMergedRecord {
  branch: string;
  base: string;
  sha: string;
  approver: string;
  approvedAt: string;
  checks: Array<{ name: string; ok: boolean }>;
}
