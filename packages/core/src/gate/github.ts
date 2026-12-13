import { HarnessError } from "../errors.js";
import type {
  GateApproveInput,
  GateApproval,
  GateCheckSummary,
  GateMergeInput,
  GateMergeResult,
  GateOpenResult,
  GateRemote,
} from "./types.js";

export interface GitHubGateOptions {
  repo: string;
  token?: string;
}

const NOT_IMPLEMENTED =
  "the github gate adapter is not implemented: it needs either the gh CLI (gh auth login) " +
  "or a token with repo scope (contents:write, pull_requests:write); see docs/architecture/change-gate.md";

/** Placeholder: keeps the interface honest without pretending we can talk to GitHub. */
export class GitHubGateRemote implements GateRemote {
  readonly kind = "github";
  readonly repo: string;

  constructor(options: GitHubGateOptions) {
    this.repo = options.repo;
  }

  open(input: { branch: string; base: string }): GateOpenResult {
    void input;
    throw new HarnessError(NOT_IMPLEMENTED, "gate_adapter_unavailable");
  }

  async checks(input: { branch: string; sha: string }): Promise<GateCheckSummary> {
    void input;
    throw new HarnessError(NOT_IMPLEMENTED, "gate_adapter_unavailable");
  }

  approve(input: GateApproveInput): GateApproval {
    void input;
    throw new HarnessError(NOT_IMPLEMENTED, "gate_adapter_unavailable");
  }

  merge(input: GateMergeInput): GateMergeResult {
    void input;
    throw new HarnessError(NOT_IMPLEMENTED, "gate_adapter_unavailable");
  }

  close(input: { branch: string; reason: string }): void {
    void input;
    throw new HarnessError(NOT_IMPLEMENTED, "gate_adapter_unavailable");
  }
}
