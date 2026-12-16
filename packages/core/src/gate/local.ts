import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { HarnessError } from "../errors.js";
import type {
  GateApproveInput,
  GateApproval,
  GateChangedFile,
  GateCheckSummary,
  GateMergeInput,
  GateMergeResult,
  GateOpenResult,
  GatePathOrigin,
  GateRemote,
} from "./types.js";

export interface LocalGateOptions {
  workspace: string;
  checks?: Array<{ name: string; command: string }>;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const FIELD_SEPARATOR = "\t";

/** Local adapter: git branches in one workspace, checks are shell commands. */
export class LocalGateRemote implements GateRemote {
  readonly kind = "local";
  private readonly workspace: string;
  private readonly checkCommands: Array<{ name: string; command: string }>;
  private readonly timeoutMs: number;

  constructor(options: LocalGateOptions) {
    this.workspace = options.workspace;
    this.checkCommands = options.checks ?? [];
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  open(input: { branch: string; base: string }): GateOpenResult {
    const sha = this.revParse(input.branch);
    this.revParse(input.base);
    return { branch: input.branch, base: input.base, sha };
  }

  async checks(input: { branch: string; sha: string }): Promise<GateCheckSummary> {
    if (this.checkCommands.length === 0) {
      throw new HarnessError("no checks configured for the local gate", "gate_no_checks");
    }
    const head = this.revParse(input.branch);
    if (head !== input.sha) {
      throw new HarnessError(
        `branch ${input.branch} moved to ${head} while the gate expected ${input.sha}`,
        "gate_sha_mismatch",
      );
    }
    return this.runChecks();
  }

  approve(input: GateApproveInput): GateApproval {
    const approvedAt = new Date();
    return {
      id: `gate-${randomBytes(3).toString("hex")}`,
      branch: input.branch,
      sha: input.sha,
      approver: input.approver,
      approvedAt: approvedAt.toISOString(),
      expiresAt: new Date(approvedAt.getTime() + input.ttlSeconds * 1000).toISOString(),
    };
  }

  merge(input: GateMergeInput): GateMergeResult {
    const head = this.revParse(input.branch);
    if (head !== input.sha) {
      throw new HarnessError(
        `branch ${input.branch} is at ${head}, approval was for ${input.sha}`,
        "gate_sha_mismatch",
      );
    }
    const baseSha = this.revParse(input.base);
    const ancestor = spawnSync("git", ["merge-base", "--is-ancestor", baseSha, head], {
      cwd: this.workspace,
      encoding: "utf8",
    });
    if (ancestor.status !== 0) {
      throw new HarnessError(
        `cannot fast-forward ${input.base} to ${head}: history diverged (no force merges)`,
        "gate_not_fast_forward",
      );
    }
    this.git(["update-ref", `refs/heads/${input.base}`, head]);
    return { branch: input.branch, base: input.base, sha: head };
  }

  /**
   * Every path this branch touches, each with the commit that introduced it. Newest
   * commit first, so a file touched twice is attributed to the later change.
   */
  changedFiles(input: { branch: string; base: string }): GateChangedFile[] {
    const range = `${this.revParse(input.base)}..${this.revParse(input.branch)}`;
    const output = this.git(["log", "--format=%H%x09%s", "--name-only", "--no-renames", range]);
    const files = new Map<string, GateChangedFile>();
    let current: GatePathOrigin | undefined;
    for (const line of output.split(/\r?\n/)) {
      if (line.trim() === "") continue;
      const tab = line.indexOf(FIELD_SEPARATOR);
      if (tab > 0 && /^[0-9a-f]{7,40}$/.test(line.slice(0, tab))) {
        current = { commit: line.slice(0, tab), subject: line.slice(tab + 1) };
        continue;
      }
      const path = line.trim();
      if (files.has(path)) continue;
      files.set(path, {
        path,
        ...(current ? { commit: current.commit, subject: current.subject } : {}),
      });
    }
    return [...files.values()];
  }

  pathOrigin(input: { branch: string; base: string; path: string }): GatePathOrigin | undefined {
    const range = `${this.revParse(input.base)}..${this.revParse(input.branch)}`;
    const output = this.git(["log", "-1", "--format=%H%x09%s", range, "--", input.path]);
    const tab = output.indexOf(FIELD_SEPARATOR);
    if (tab <= 0) return undefined;
    return { commit: output.slice(0, tab), subject: output.slice(tab + 1) };
  }

  close(input: { branch: string; reason: string }): void {
    void input;
  }

  private runChecks(): GateCheckSummary {
    const results = this.checkCommands.map((check) => {
      const run = spawnSync(check.command, {
        cwd: this.workspace,
        shell: true,
        encoding: "utf8",
        timeout: this.timeoutMs,
      });
      return {
        name: check.name,
        ok: run.status === 0,
        exitCode: run.status,
        output: tail(`${run.stdout ?? ""}${run.stderr ?? ""}`),
      };
    });
    return { ok: results.every((result) => result.ok), results };
  }

  private revParse(ref: string): string {
    try {
      return this.git(["rev-parse", "--verify", `${ref}^{commit}`]);
    } catch {
      throw new HarnessError(`unknown git ref: ${ref}`, "gate_unknown_ref");
    }
  }

  private git(args: string[]): string {
    return execFileSync("git", args, { cwd: this.workspace, encoding: "utf8" }).trim();
  }
}

function tail(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > 2_000 ? trimmed.slice(-2_000) : trimmed;
}
