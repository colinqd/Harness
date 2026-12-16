import { execFileSync } from "node:child_process";
import { HarnessError } from "../errors.js";
import type {
  GateApproveInput,
  GateApproval,
  GateChangedFile,
  GateCheckResult,
  GateCheckSummary,
  GateMergeInput,
  GateMergeResult,
  GateOpenResult,
  GatePathOrigin,
  GateRemote,
} from "./types.js";

export type GitHubMergeMethod = "squash" | "merge" | "rebase";

export interface GitHubGateOptions {
  /** `owner/name`; resolve it with `detectGitHubRepo()` when you only have a checkout. */
  repo: string;
  /** Defaults to GITHUB_TOKEN, then GH_TOKEN. */
  token?: string;
  /** GitHub.com by default; set GITHUB_API_URL for GHES (`https://ghe.example/api/v3`). */
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  /** Default: squash. A merge commit or rebase is allowed, force never is. */
  mergeMethod?: GitHubMergeMethod;
  /** Names that must exist and pass; also read from HARNESS_REQUIRED_CHECKS. */
  requiredChecks?: string[];
  /** Pull request title/body used when `open` has to create one. */
  title?: string;
  body?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

interface PullView {
  number: number;
  headSha: string;
  merged: boolean;
  state: string;
  mergeCommitSha?: string;
  url: string;
}

const DEFAULT_API = "https://api.github.com";
const SCOPES_HINT =
  "the github gate needs a token with the repo scope (classic) or contents:write + pull_requests:write (fine-grained); " +
  "export GITHUB_TOKEN or GH_TOKEN, or pass --token. See docs/architecture/change-gate.md";

/**
 * REST v3 gate adapter. Every call is a plain fetch against the documented API:
 * no octokit, no gh CLI, no shelling out.
 */
export class GitHubGateRemote implements GateRemote {
  readonly kind = "github";
  readonly repo: string;
  private readonly token?: string;
  private readonly apiBaseUrl: string;
  private readonly fetchImpl?: typeof fetch;
  private readonly mergeMethod: GitHubMergeMethod;
  private readonly requiredChecks: string[];
  private readonly title: string;
  private readonly body: string;
  private readonly now: () => Date;
  private readonly pulls = new Map<string, PullView>();

  constructor(options: GitHubGateOptions) {
    const env = options.env ?? process.env;
    this.repo = options.repo;
    this.token = options.token ?? env.GITHUB_TOKEN ?? env.GH_TOKEN;
    this.apiBaseUrl = (options.apiBaseUrl ?? env.GITHUB_API_URL ?? DEFAULT_API).replace(/\/+$/, "");
    if (options.fetchImpl) this.fetchImpl = options.fetchImpl;
    const method = options.mergeMethod ?? (env.HARNESS_MERGE_METHOD as GitHubMergeMethod | undefined) ?? "squash";
    if (method !== "squash" && method !== "merge" && method !== "rebase") {
      throw new HarnessError(
        `unsupported merge method: ${String(method)} (use squash, merge or rebase; force is never used)`,
        "gate_merge_method",
      );
    }
    this.mergeMethod = method;
    this.requiredChecks = (options.requiredChecks ?? parseList(env.HARNESS_REQUIRED_CHECKS)).map((name) => name.trim());
    this.title = options.title ?? "harness gate";
    this.body = options.body ?? "Opened by `harness gate` so the change gate can run checks on a real pull request.";
    this.now = options.now ?? (() => new Date());
  }

  async open(input: { branch: string; base: string }): Promise<GateOpenResult> {
    this.assertToken();
    const existing = await this.findPull(input.branch);
    if (existing) {
      this.pulls.set(input.branch, existing);
      return { branch: input.branch, base: input.base, sha: existing.headSha };
    }
    const created = await this.request("POST", `/repos/${this.repo}/pulls`, {
      title: this.title,
      body: this.body,
      head: input.branch,
      base: input.base,
    });
    const pull = toPullView(created);
    this.pulls.set(input.branch, pull);
    return { branch: input.branch, base: input.base, sha: pull.headSha };
  }

  async checks(input: { branch: string; sha: string }): Promise<GateCheckSummary> {
    this.assertToken();
    const results: GateCheckResult[] = [];

    const runs = await this.request(
      "GET",
      `/repos/${this.repo}/commits/${input.sha}/check-runs?per_page=100&filter=latest`,
    );
    for (const run of asArray(runs.check_runs)) {
      results.push(checkRunResult(run));
    }

    const status = await this.request("GET", `/repos/${this.repo}/commits/${input.sha}/status`);
    const statuses = asArray(status.statuses);
    if (statuses.length === 0 && results.length === 0) {
      results.push({
        name: "github-status",
        ok: false,
        exitCode: null,
        output: "no checks reported for this commit yet (pending)",
      });
    } else if (statuses.length > 0) {
      results.push({
        name: "github-status",
        ok: status.state === "success",
        exitCode: status.state === "success" ? 0 : null,
        output: `combined status: ${String(status.state ?? "unknown")}`,
      });
    }

    for (const required of this.requiredChecks) {
      if (required === "") continue;
      if (!results.some((result) => result.name === required)) {
        results.push({ name: required, ok: false, exitCode: null, output: "required check missing" });
      }
    }

    const ok = results.length > 0 && results.every((result) => result.ok);
    return { ok, results };
  }

  async approve(input: GateApproveInput): Promise<GateApproval> {
    this.assertToken();
    const approvedAt = this.now();
    const approval: GateApproval = {
      id: `gate-${input.sha.slice(0, 7)}-${approvedAt.getTime().toString(36)}`,
      branch: input.branch,
      sha: input.sha,
      approver: input.approver,
      approvedAt: approvedAt.toISOString(),
      expiresAt: new Date(approvedAt.getTime() + input.ttlSeconds * 1000).toISOString(),
    };
    // GitHub does not let a third party approve on someone's behalf (and code-owner
    // reviews cannot be forged), so this is a local token plus a visible comment.
    const pull = await this.findPull(input.branch);
    if (!pull) {
      return { ...approval, commented: false };
    }
    await this.request("POST", `/repos/${this.repo}/issues/${pull.number}/comments`, {
      body: [
        `harness gate: approved \`${input.sha}\` by ${input.approver}`,
        "",
        `Token expires at ${approval.expiresAt}. This comment records the approval; it does not satisfy`,
        "GitHub review or code-owner rules, and the merge still requires the checks below to pass.",
      ].join("\n"),
    });
    this.pulls.set(input.branch, pull);
    return { ...approval, commented: true, pullRequestUrl: pull.url };
  }

  async merge(input: GateMergeInput): Promise<GateMergeResult> {
    this.assertToken();
    const opened = await this.open({ branch: input.branch, base: input.base });
    const pull = this.pulls.get(input.branch) ?? (await this.findPull(input.branch));
    if (!pull) {
      throw new HarnessError(
        `no pull request for ${input.branch}: open it first (harness gate open)`,
        "gate_pr_missing",
      );
    }
    if (pull.merged) {
      // Idempotent: a second merge of an already merged pull request is a no-op.
      return { branch: input.branch, base: input.base, sha: pull.mergeCommitSha ?? opened.sha };
    }
    if (pull.state === "closed") {
      throw new HarnessError(
        `pull request #${pull.number} for ${input.branch} is closed without merging; reopen it or open a new one`,
        "gate_pr_closed",
      );
    }
    if (pull.headSha !== input.sha) {
      throw new HarnessError(
        `pull request #${pull.number} head is ${pull.headSha}, approval was for ${input.sha}`,
        "gate_sha_mismatch",
      );
    }

    const response = await this.request(
      "PUT",
      `/repos/${this.repo}/pulls/${pull.number}/merge`,
      { sha: input.sha, merge_method: this.mergeMethod },
      405,
      409,
    ).catch((error: unknown) => {
      if (error instanceof HarnessError && error.code === "gate_status_405") {
        throw new HarnessError(
          `GitHub refused to merge #${pull.number}: branch protection or conflicts (${describeBody(error.message)})`,
          "gate_not_mergeable",
        );
      }
      if (error instanceof HarnessError && error.code === "gate_status_409") {
        throw new HarnessError(
          `pull request #${pull.number} moved while merging (head is no longer ${input.sha}); re-run the checks`,
          "gate_sha_mismatch",
        );
      }
      throw error;
    });

    if (response.merged !== true) {
      throw new HarnessError(
        `GitHub did not merge #${pull.number}: ${String(response.message ?? "unknown reason")}`,
        "gate_not_mergeable",
      );
    }
    const mergedSha = typeof response.sha === "string" ? response.sha : input.sha;
    this.pulls.set(input.branch, { ...pull, merged: true, state: "closed", mergeCommitSha: mergedSha });
    return { branch: input.branch, base: input.base, sha: mergedSha };
  }

  /**
   * Files the branch changes, from the compare API. GitHub does not say which
   * commit introduced each file there, so attribution is a separate, lazily asked
   * question (see pathOrigin) that only costs a request when explaining a refusal.
   */
  async changedFiles(input: { branch: string; base: string }): Promise<GateChangedFile[]> {
    this.assertToken();
    const owner = this.repo;
    const base = encodeURIComponent(input.base);
    const head = encodeURIComponent(input.branch);
    const view = await this.request("GET", `/repos/${owner}/compare/${base}...${head}`);
    const files = Array.isArray(view.files) ? (view.files as Array<{ filename?: unknown }>) : [];
    return files
      .map((file) => (typeof file.filename === "string" ? file.filename : undefined))
      .filter((path): path is string => path !== undefined)
      .map((path) => ({ path }));
  }

  async pathOrigin(input: { branch: string; base: string; path: string }): Promise<GatePathOrigin | undefined> {
    this.assertToken();
    const query = encodeURIComponent(input.path);
    const head = encodeURIComponent(input.branch);
    const list = await this.request("GET", `/repos/${this.repo}/commits?sha=${head}&path=${query}&per_page=1`);
    if (!Array.isArray(list) || list.length === 0) return undefined;
    const first = list[0] as { sha?: unknown; commit?: { message?: unknown } };
    if (typeof first.sha !== "string") return undefined;
    const message = typeof first.commit?.message === "string" ? first.commit.message.split(/\r?\n/)[0] : undefined;
    return { commit: first.sha, ...(message ? { subject: message } : {}) };
  }

  async close(input: { branch: string; reason: string }): Promise<void> {
    this.assertToken();
    const pull = await this.findPull(input.branch);
    if (!pull || pull.merged) return;
    if (pull.state === "open") {
      await this.request("POST", `/repos/${this.repo}/issues/${pull.number}/comments`, {
        body: `harness gate closed this pull request: ${input.reason}`,
      });
      // Deliberately no branch deletion and no force anywhere: a rejected gate
      // leaves the branch intact so a person can inspect and fix it.
      await this.request("PATCH", `/repos/${this.repo}/pulls/${pull.number}`, { state: "closed" });
    }
    this.pulls.delete(input.branch);
  }

  private async findPull(branch: string): Promise<PullView | undefined> {
    const owner = this.repo.split("/")[0] ?? "";
    const pulls = await this.request(
      "GET",
      `/repos/${this.repo}/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=all&per_page=1`,
    );
    const first = asArray(pulls)[0];
    return first === undefined ? undefined : toPullView(first);
  }

  private assertToken(): void {
    if (this.token === undefined || this.token.trim() === "") {
      throw new HarnessError(`GITHUB_TOKEN is not set: ${SCOPES_HINT}`, "gate_adapter_unavailable");
    }
  }

  private async request(
    method: string,
    path: string,
    body?: unknown,
    ...allowedFailures: number[]
  ): Promise<Record<string, unknown>> {
    const fetchImpl = this.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") {
      throw new HarnessError("no fetch implementation available for the github gate", "gate_adapter_unavailable");
    }
    const response = await fetchImpl(`${this.apiBaseUrl}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${this.token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "harness-gate",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    const payload = parseJson(text);
    if (!response.ok) {
      if (allowedFailures.includes(response.status)) {
        throw new HarnessError(
          `${response.status}: ${String(payload.message ?? text)}`,
          `gate_status_${response.status}`,
        );
      }
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        throw new HarnessError(
          `GitHub refused ${method} ${path} (${response.status}): ${SCOPES_HINT}${payload.message ? ` — ${String(payload.message)}` : ""}`,
          "gate_adapter_forbidden",
        );
      }
      throw new HarnessError(
        `GitHub ${method} ${path} failed (${response.status}): ${String(payload.message ?? text)}`,
        "gate_adapter_failed",
      );
    }
    return payload;
  }
}

/** Accepts `git@github.com:owner/name.git`, `https://github.com/owner/name.git`, with a path prefix for GHES. */
export function repoFromRemoteUrl(url: string): string | undefined {
  const trimmed = url.trim();
  const ssh = /^git@[^:]+:(.+?)(?:\.git)?$/.exec(trimmed);
  if (ssh) return normalizeRepo(ssh[1]!);
  const http = /^https?:\/\/[^/]+\/(.+?)(?:\.git)?\/?$/.exec(trimmed);
  if (http) return normalizeRepo(http[1]!);
  return undefined;
}

function normalizeRepo(path: string): string | undefined {
  const parts = path.replace(/\.git$/, "").split("/").filter((part) => part !== "");
  if (parts.length < 2) return undefined;
  const [owner, name] = [parts[parts.length - 2]!, parts[parts.length - 1]!];
  return `${owner}/${name}`;
}

/** Reads `git remote get-url origin` in a checkout; undefined when there is no origin. */
export function detectGitHubRepo(workspace: string): string | undefined {
  try {
    const url = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd: workspace,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
      windowsHide: true,
    }).trim();
    return repoFromRemoteUrl(url);
  } catch {
    return undefined;
  }
}

export function parseList(value: string | undefined): string[] {
  if (value === undefined) return [];
  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

function checkRunResult(run: Record<string, unknown>): GateCheckResult {
  const name = typeof run.name === "string" ? run.name : "check";
  const status = typeof run.status === "string" ? run.status : "unknown";
  const conclusion = typeof run.conclusion === "string" ? run.conclusion : undefined;
  if (status !== "completed") {
    return { name, ok: false, exitCode: null, output: `pending (${status})` };
  }
  if (conclusion === "success" || conclusion === "neutral" || conclusion === "skipped") {
    return { name, ok: true, exitCode: 0, output: String(conclusion) };
  }
  return { name, ok: false, exitCode: 1, output: String(conclusion ?? "failed") };
}

function toPullView(value: unknown): PullView {
  const record = (value ?? {}) as Record<string, unknown>;
  const head = (record.head ?? {}) as Record<string, unknown>;
  return {
    number: typeof record.number === "number" ? record.number : 0,
    headSha: typeof head.sha === "string" ? head.sha : "",
    merged: record.merged === true,
    state: typeof record.state === "string" ? record.state : "unknown",
    ...(typeof record.merge_commit_sha === "string" ? { mergeCommitSha: record.merge_commit_sha } : {}),
    url: typeof record.html_url === "string" ? record.html_url : "",
  };
}

function asArray(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? (value as Array<Record<string, unknown>>) : [];
}

function parseJson(text: string): Record<string, unknown> {
  if (text.trim() === "") return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : { message: text };
  } catch {
    return { message: text };
  }
}

function describeBody(message: string): string {
  return message.replace(/^\d+:\s*/, "");
}
