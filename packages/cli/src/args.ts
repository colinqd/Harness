import { VERSION, type ProviderKind } from "@harness/core";

export interface CliArgs {
  headless?: string;
  resume?: string;
  provider?: ProviderKind;
  model?: string;
  cwd?: string;
  sessionDir?: string;
  yes: boolean;
  help: boolean;
  version: boolean;
}

export function parseArgs(argv: string[]): { args: CliArgs; errors: string[] } {
  const args: CliArgs = { yes: false, help: false, version: false };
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
      case "--yes":
      case "-y":
        args.yes = true;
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
    "",
    "options:",
    "  --provider openai|mock          provider for this run (default: auto)",
    "  --model <name>                  model id (default: MODEL or gpt-4o-mini)",
    "  --cwd <path>                    workspace root (default: cwd)",
    "  --session-dir <path>            event log directory (default: <workspace>/.harness/sessions)",
    "  --yes, -y                       auto-approve ask-level tool calls",
    "  --version, -v                   print version",
    "  --help, -h                      print help",
    "",
    "environment:",
    "  OPENAI_API_KEY, OPENAI_BASE_URL, MODEL, HARNESS_PROVIDER",
    "  HARNESS_APPROVAL=ask|allow|deny, HARNESS_TOKEN_BUDGET, HARNESS_MAX_STEPS",
    "",
  ].join("\n");
}
