import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ChangeGate,
  LocalGateRemote,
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
    const gate = new ChangeGate({
      remote: new LocalGateRemote({ workspace: config.workspace, checks: resolveChecks(options.checks) }),
      session,
    });
    const approval = gate.approve({
      branch,
      sha,
      approver: options.approver ?? "reviewer",
      ttlSeconds: options.ttl ?? 900,
    });
    process.stdout.write(
      `approved ${branch} at ${approval.sha} by ${approval.approver}; expires ${approval.expiresAt}\n`,
    );
    return 0;
  }

  if (action === "merge") {
    const branch = options.positional[0];
    if (!branch) {
      process.stderr.write("error: gate merge requires a branch\n");
      return 2;
    }
    const base = options.base ?? "main";
    const remote = new LocalGateRemote({ workspace: config.workspace, checks: resolveChecks(options.checks) });
    const gate = new ChangeGate({ remote, session });
    const restored = gate.recover(session);
    if (restored > 0) process.stdout.write(`recovered ${restored} approval token(s) from the gate log\n`);

    const opened = gate.open({ branch, base });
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
      process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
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
  error?: string;
}

function parseOptions(argv: string[]): GateCliOptions {
  const options: GateCliOptions = { checks: [], positional: [] };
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
      default:
        if (token.startsWith("--")) options.error = `unknown option ${token}`;
        else options.positional.push(token);
    }
  }
  return options;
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
