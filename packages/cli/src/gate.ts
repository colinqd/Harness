import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describeError, exitCodeFor } from "./exit.js";
import {
  ChangeGate,
  GitHubGateRemote,
  HarnessError,
  LocalGateRemote,
  detectGitHubRepo,
  parseList,
  SessionStore,
  loadConfig,
  type GateCheck,
  type HarnessConfig,
  type Session,
} from "@harness/core";

export const GATE_USAGE = [
  "gate commands:",
  '  harness gate approve <sha> [--branch feature] [--approver <name>] [--ttl 900] [--cwd <dir>]',
  "  harness gate merge <branch> [--base main] [--check name=command] [--cwd <dir>]",
  "",
  "  --remote local|github   which gate to talk to (default: HARNESS_GATE_REMOTE or local)",
  "  --repo owner/name       github repo (default: parsed from `git remote get-url origin`)",
  "  --merge-method squash|merge|rebase   github only; force is never used",
  "  --token <token>         github only; defaults to GITHUB_TOKEN or GH_TOKEN",
  "  --required-check <name> github only, repeatable (default: HARNESS_REQUIRED_CHECKS)",
  "",
  "  Checks default to `npx --yes pnpm@10.18.3 build` and `... test`; override with --check.",
  "  The approval token lasts 15 minutes unless --ttl says otherwise.",
  "",
].join("\n");

const DEFAULT_CHECKS: GateCheck[] = [
  { name: "build", command: "npx --yes pnpm@10.18.3 build" },
  { name: "test", command: "npx --yes pnpm@10.18.3 test" },
];

export async function runGateCommand(argv: string[]): Promise<number> {
  const [action, ...rest] = argv;
  if (action === undefined || action === "help" || action === "--help") {
    process.stdout.write(GATE_USAGE);
    return action === undefined ? 2 : 0;
  }

  const options = parseOptions(rest);
  if (options.error) {
    process.stderr.write(`error: ${options.error}\n\n${GATE_USAGE}`);
    return 2;
  }
  const config = loadConfig({ ...(options.cwd ? { workspace: options.cwd } : {}) });
  const session = openGateSession(config);

  if (action === "approve") {
    const sha = options.positional[0];
    if (!sha) {
      process.stderr.write("error: gate approve requires a sha\n");
      return 2;
    }
    const branch = options.branch ?? "feature";
    try {
      const gate = new ChangeGate({
        remote: buildRemote(config.workspace, options),
        session,
        allowedPaths: config.allowedPaths,
        allowRootScratchFiles: config.allowRootScratchFiles,
      });
      const approval = await gate.approve({
        branch,
        sha,
        approver: options.approver ?? "reviewer",
        ttlSeconds: options.ttl ?? 900,
      });
      process.stdout.write(
        [
          `approved ${branch} at ${approval.sha} by ${approval.approver}; expires ${approval.expiresAt}`,
          approval.commented === true
            ? `comment    recorded on the pull request${approval.pullRequestUrl ? ` (${approval.pullRequestUrl})` : ""}`
            : "comment    no pull request yet: this approval is local only (GitHub review rules are not satisfied)",
          "",
        ].join("\n"),
      );
      return 0;
    } catch (error) {
      process.stderr.write(`error: ${describeError(error)}\n`);
      return exitCodeFor(error);
    }
  }

  if (action === "merge") {
    const branch = options.positional[0];
    if (!branch) {
      process.stderr.write("error: gate merge requires a branch\n");
      return 2;
    }
    const base = options.base ?? "main";
    let remote;
    try {
      remote = buildRemote(config.workspace, options);
    } catch (error) {
      process.stderr.write(`error: ${describeError(error)}\n`);
      return exitCodeFor(error);
    }
    const gate = new ChangeGate({
      remote,
      session,
      allowedPaths: config.allowedPaths,
      allowRootScratchFiles: config.allowRootScratchFiles,
    });
    const restored = gate.recover(session);
    if (restored > 0) process.stdout.write(`recovered ${restored} approval token(s) from the gate log\n`);

    const opened = await gate.open({ branch, base });
    const checks = await gate.check({ branch, base });
    process.stdout.write(
      [
        `branch   ${branch} -> ${base}`,
        `head     ${opened.sha}`,
        "checks:",
        ...checks.results.map((check) => `  ${check.name}  ${check.ok ? "ok" : "failed"}`),
        "",
      ].join("\n"),
    );

    try {
      const merged = await gate.merge({ branch, base });
      process.stdout.write(`merged ${branch} -> ${base} at ${merged.sha} (fast-forward)\n`);
      return 0;
    } catch (error) {
      process.stderr.write(`error: ${describeError(error)}\n`);
      return exitCodeFor(error);
    }
  }

  process.stderr.write(`error: unknown gate action ${action}\n\n${GATE_USAGE}`);
  return 2;
}

interface GateCliOptions {
  cwd?: string;
  branch?: string;
  base?: string;
  approver?: string;
  ttl?: number;
  checks: GateCheck[];
  positional: string[];
  remote?: string;
  repo?: string;
  mergeMethod?: string;
  token?: string;
  requiredChecks: string[];
  error?: string;
}

function parseOptions(argv: string[]): GateCliOptions {
  const options: GateCliOptions = { checks: [], positional: [], requiredChecks: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    const [flag, inline] = token.startsWith("--") && token.includes("=")
      ? [token.slice(0, token.indexOf("=")), token.slice(token.indexOf("=") + 1)]
      : [token, undefined];
    const takeValue = (): string | undefined => {
      if (inline !== undefined) return inline;
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) return undefined;
      index += 1;
      return next;
    };
    switch (flag) {
      case "--cwd":
        options.cwd = takeValue();
        if (!options.cwd) options.error = "--cwd requires a directory";
        break;
      case "--branch":
        options.branch = takeValue();
        break;
      case "--base":
        options.base = takeValue();
        break;
      case "--approver":
        options.approver = takeValue();
        break;
      case "--ttl": {
        const value = takeValue();
        options.ttl = value === undefined ? undefined : Number(value);
        if (options.ttl !== undefined && (!Number.isFinite(options.ttl) || options.ttl < 1)) {
          options.error = "--ttl must be a positive number of seconds";
        }
        break;
      }
      case "--check": {
        const value = takeValue();
        const split = value?.indexOf("=") ?? -1;
        if (!value || split <= 0) {
          options.error = "--check expects name=command";
          break;
        }
        options.checks.push({ name: value.slice(0, split), command: value.slice(split + 1) });
        break;
      }
      case "--remote": {
        const value = takeValue();
        if (value !== "local" && value !== "github") options.error = "--remote must be local or github";
        else options.remote = value;
        break;
      }
      case "--repo":
        options.repo = takeValue();
        if (!options.repo) options.error = "--repo requires owner/name";
        break;
      case "--merge-method": {
        const value = takeValue();
        if (value !== "squash" && value !== "merge" && value !== "rebase") {
          options.error = "--merge-method must be squash, merge or rebase";
        } else options.mergeMethod = value;
        break;
      }
      case "--token":
        options.token = takeValue();
        if (!options.token) options.error = "--token requires a value";
        break;
      case "--required-check": {
        const value = takeValue();
        if (!value) options.error = "--required-check requires a check name";
        else options.requiredChecks.push(value);
        break;
      }
      default:
        if (token.startsWith("--")) options.error = `unknown option ${token}`;
        else options.positional.push(token);
    }
  }
  return options;
}

function buildRemote(workspace: string, options: GateCliOptions): LocalGateRemote | GitHubGateRemote {
  const kind = options.remote ?? process.env.HARNESS_GATE_REMOTE ?? "local";
  if (kind === "github") {
    const repo = options.repo ?? detectGitHubRepo(workspace);
    if (!repo) {
      throw new HarnessError(
        "cannot tell which github repository to use: pass --repo owner/name or set an origin remote",
        "gate_adapter_unavailable",
      );
    }
    const requiredChecks =
      options.requiredChecks.length > 0 ? options.requiredChecks : parseList(process.env.HARNESS_REQUIRED_CHECKS);
    return new GitHubGateRemote({
      repo,
      ...(options.token ? { token: options.token } : {}),
      ...(options.mergeMethod ? { mergeMethod: options.mergeMethod as "squash" | "merge" | "rebase" } : {}),
      requiredChecks,
    });
  }
  return new LocalGateRemote({ workspace, checks: resolveChecks(options.checks) });
}

function resolveChecks(overrides: GateCheck[]): GateCheck[] {
  return overrides.length > 0 ? overrides : DEFAULT_CHECKS;
}

function openGateSession(config: HarnessConfig): Session {
  const store = new SessionStore(config.sessionDir);
  const dir = join(config.workspace, ".harness", "gate");
  const marker = join(dir, "session.id");
  if (existsSync(marker)) {
    const id = readFileSync(marker, "utf8").trim();
    if (id !== "") {
      try {
        return store.resume(id);
      } catch {
        // fall through and create a fresh gate log
      }
    }
  }
  const session = store.create({ workspace: config.workspace, provider: "mock", model: "mock-1" });
  mkdirSync(dir, { recursive: true });
  writeFileSync(marker, session.id, "utf8");
  return session;
}
