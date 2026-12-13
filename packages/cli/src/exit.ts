export const EXIT = {
  /** The command did what it says. */
  ok: 0,
  /** The command ran but the task or a check failed (thread failed, gate refused). */
  task: 1,
  /** The command line itself is wrong; nothing ran. */
  usage: 2,
  /** The environment is wrong: missing key, network down, port taken, denied. */
  environment: 3,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

const ENVIRONMENT_PREFIXES = ["provider", "models", "network", "gate_adapter"];
const ENVIRONMENT_CODES = new Set([
  "web_port_in_use",
  "web_listen_failed",
  "api_key_missing",
  "permission_denied",
  "sandbox_unavailable",
]);

const NETWORK_PATTERN = /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket hang up|network/i;

/** Maps a thrown error to the documented exit code; anything unknown is a task failure. */
export function exitCodeFor(error: unknown): ExitCode {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string") {
    if (ENVIRONMENT_CODES.has(code)) return EXIT.environment;
    if (ENVIRONMENT_PREFIXES.some((prefix) => code.startsWith(prefix))) return EXIT.environment;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (NETWORK_PATTERN.test(message)) return EXIT.environment;
  return EXIT.task;
}

/** One line for stderr: never a stack, always the code when there is one. */
export function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && !message.startsWith(`${code}:`) ? `${code}: ${message}` : message;
}

export function hasJsonFlag(argv: string[]): boolean {
  return argv.includes("--json");
}

/** One line of JSON on stdout: the whole point of `--json` is that it pipes. */
export function writeJsonLine(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}
