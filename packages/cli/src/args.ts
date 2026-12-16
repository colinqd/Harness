import {
  APPROVAL_POLICIES,
  SAFETY_MODES,
  isApprovalPolicy,
  type ApprovalPolicy,
  type ProviderKind,
  type SafetyMode,
  VERSION,
} from "@harness/core";

export interface CliArgs {
  headless?: string;
  resume?: string;
  provider?: ProviderKind;
  model?: string;
  cwd?: string;
  sessionDir?: string;
  safety?: SafetyMode;
  approval?: ApprovalPolicy;
  yes: boolean;
  yesOff: boolean;
  noStream: boolean;
  help: boolean;
  version: boolean;
}

export function parseArgs(argv: string[]): { args: CliArgs; errors: string[] } {
  const args: CliArgs = { yes: false, yesOff: false, noStream: false, help: false, version: false };
  const errors: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    const separator = token.indexOf("=");
    const flag = token.startsWith("-") && separator > 0 ? token.slice(0, separator) : token;
    const inline = token.startsWith("-") && separator > 0 ? token.slice(separator + 1) : undefined;
    const takeValue = (): string | undefined => {
      if (inline !== undefined) return inline;
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) return undefined;
      index += 1;
      return next;
    };

    switch (flag) {
      case "--headless": {
        const value = takeValue();
        if (!value) errors.push("--headless requires a prompt");
        else args.headless = value;
        break;
      }
      case "--resume": {
        const value = takeValue();
        if (!value) errors.push("--resume requires a session id");
        else args.resume = value;
        break;
      }
      case "--provider": {
        const value = takeValue();
        if (value === "openai" || value === "mock") args.provider = value;
        else errors.push("--provider must be openai or mock");
        break;
      }
      case "--model": {
        const value = takeValue();
        if (!value) errors.push("--model requires a value");
        else args.model = value;
        break;
      }
      case "--cwd": {
        const value = takeValue();
        if (!value) errors.push("--cwd requires a path");
        else args.cwd = value;
        break;
      }
      case "--session-dir": {
        const value = takeValue();
        if (!value) errors.push("--session-dir requires a path");
        else args.sessionDir = value;
        break;
      }
      case "--safety": {
        const value = takeValue();
        if (!value) errors.push(`--safety requires a mode (${SAFETY_MODES.join("|")})`);
        else if (!(SAFETY_MODES as readonly string[]).includes(value)) {
          errors.push(`--safety must be ${SAFETY_MODES.join("|")}`);
        } else args.safety = value as SafetyMode;
        break;
      }
      case "--approval": {
        const value = takeValue();
        if (!value) errors.push(`--approval requires a policy (${APPROVAL_POLICIES.join("|")})`);
        else if (!isApprovalPolicy(value)) {
          errors.push(`--approval must be ${APPROVAL_POLICIES.join("|")}`);
        } else args.approval = value;
        break;
      }
      case "--yes":
      case "-y":
        args.yes = true;
        break;
      case "--yes-off":
        args.yesOff = true;
        break;
      case "--no-stream":
        args.noStream = true;
        break;
      case "--help":
      case "-h":
        args.help = true;
        break;
      case "--version":
      case "-v":
        args.version = true;
        break;
      default:
        if (flag.startsWith("-")) errors.push(`unknown option: ${flag}`);
        else if (args.headless === undefined) args.headless = token;
        else errors.push(`unexpected argument: ${token}`);
    }
  }

  return { args, errors };
}

export function usage(): string {
  return [
    `harness ${VERSION} (M0)`,
    "",
    "usage:",
    "  harness                         start the REPL",
    '  harness --headless "say hi"     run one prompt and exit',
    "  harness --resume <session-id>   continue an existing session",
    '  harness thread new "<task>"     create and run a thread',
    '  harness thread send <id> "..."  send a message to a thread',
    "  harness memory <add|list|search|forget>   long-lived memory entries",
    "  harness models                  list the models this token may use (with prices)",
    "  harness threads                 list threads, status and cost",
    "  harness web                     board for threads, automations and memory (--allow-write for the console)",
    "  harness desktop                 the same console in an app window (msedge/chrome --app)",
    "  harness desktop shortcut        print/write a Desktop .cmd + .lnk launcher",
    "  harness doctor                  check node, git, key, gateway, worktree, .harness write access",
    "  harness mcp <list|tools|add|remove>   external MCP servers as mcp__<server>__<tool>",
    "  harness init [--yes] [--force]       write a minimal .harness skeleton (config, pricing, skill, plugin, hook)",
    "  harness skills <list|show <name>>     SKILL.md discovery, frontmatter and body",
    "  harness plugins [list]                .harness/plugins/*.mjs tools as plugin__<plugin>__<tool>",
    "  harness thread logs <id>        print a thread event log",
    "  harness replay <id> [--step N]  read a thread as turns and steps (--json for structure)",
    "  harness fork <id> --at <seq>    copy a thread up to a seq into a new thread you can continue",
    "  harness diff <a> <b>            first step two runs disagree on",
    "",
    "options:",
    "  --safety <mode>                 strict | standard | permissive | off (default: standard)",
    "  --yes-off                       allow --safety off in non-interactive mode",
    "  --provider openai|mock          provider for this run (default: auto)",
    "  --model <name>                  model id (default: MODEL or gpt-4o-mini)",
    "  --cwd <path>                    workspace root (default: cwd)",
    "  --session-dir <path>            event log directory (default: <workspace>/.harness/sessions)",
    "  --no-stream                     disable SSE streaming (mock is always non-streaming)",
    "  --approval <policy>             interactive (default) | auto-read | auto: who answers ask-level calls in headless runs",
    "  --yes, -y                       auto-approve ask-level tool calls (same as --approval auto)",
    "  --json                          one line of JSON for list commands (threads, auto list,",
    "                                  memory list, models, crew new)",
    "",
    "  exit codes: 0 ok · 1 task or check failed · 2 usage · 3 environment (key, network, port)",
    "  --version, -v                   print version",
    "  --help, -h                      print help",
    "",
    "safety:",
    "  config file <workspace>/harness.config.json  {\"safety\":{\"mode\":\"standard\"}}",
    "  env  HARNESS_SAFETY=strict|standard|permissive|off",
    "  CLI  --safety <mode>            highest priority; --resume keeps the recorded mode",
    "  off disables approvals and path/command restrictions but keeps audit, loop,",
    "  cost limits, safety-config immutability and subagent narrowing.",
    "",
    "environment:",
    "  OPENAI_API_KEY, OPENAI_BASE_URL, MODEL, HARNESS_PROVIDER",
    "  HARNESS_SAFETY, HARNESS_APPROVAL (deprecated alias), HARNESS_TOKEN_BUDGET, HARNESS_MAX_STEPS",
    "",
  ].join("\n");
}
