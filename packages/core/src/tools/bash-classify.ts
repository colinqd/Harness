/**
 * Three-way classification of a shell command, for the one question a policy
 * cannot answer on its own: "can `auto-read` approve this `bash` call?"
 *
 * The rule is deliberately pessimistic. A command is `read-only` only when every
 * segment starts with a program on a short list and carries no redirection, no
 * command substitution and no path outside the workspace tricky bits. Anything
 * unfamiliar is `unknown`, and `unknown` is never auto-approved: a wrong "yes"
 * here writes files, so the failure mode has to be "the model asks" rather than
 * "the sandbox guessed".
 */
import { stripQuoted } from "./shell.js";

export type CommandClass = "read-only" | "mutating" | "unknown";

export interface CommandClassification {
  kind: CommandClass;
  /** What decided it, so the refusal can be explained without re-parsing. */
  reason: string;
}

const READ_ONLY_SIMPLE = new Set(["ls", "cat", "head", "tail", "wc", "grep", "rg", "find", "pwd", "echo"]);
const READ_ONLY_GIT = new Set(["status", "log", "diff", "show"]);

const MUTATING_SIMPLE = new Set([
  "rm",
  "rmdir",
  "mv",
  "cp",
  "tee",
  "touch",
  "mkdir",
  "ln",
  "chmod",
  "chown",
  "dd",
  "truncate",
  "sed",
  "perl",
  "python",
  "python3",
  "pip",
  "pip3",
  "uv",
  "cargo",
  "go",
  "curl",
  "wget",
  "ssh",
  "scp",
  "rsync",
  "tar",
  "zip",
  "unzip",
  "docker",
  "kubectl",
  "del",
  "erase",
  "rd",
  "copy",
  "move",
  "ren",
  "set",
  "setx",
  "powershell",
  "pwsh",
  "cmd",
  "start",
  "shutdown",
  "reg",
  "schtasks",
]);

/** Flags that turn an otherwise read-only program into a writer. */
const WRITING_FLAGS = new Set(["-delete", "-exec", "--exec", "-execdir", "--execdir", "-ok", "-okdir"]);

const SUBSTITUTION = /\$\(|`/;
const REDIRECTION = /(^|[^0-9])>>?/;
const ABSOLUTE_PATH = /(^|[\s"'=,:(/\\])[A-Za-z]:[\\/]|(^|[\s"'=,])\/|(^|[\s"'=,])~/;
const PARENT_TRAVERSAL = /(^|[\s"'=,/])\.\.([/\\]|$)/;

/** Splits on `|`, `||`, `&&`, `;` and newlines, ignoring anything inside quotes. */
export function splitCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (quote) {
      current += char;
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "|" || char === "&" || char === ";" || char === "\n") {
      const isOr = char === "|" && command[index + 1] === "|";
      const isAnd = char === "&" && command[index + 1] === "&";
      segments.push(current);
      current = "";
      if (isOr || isAnd) index += 1;
      continue;
    }
    current += char;
  }
  segments.push(current);
  return segments.map((segment) => segment.trim()).filter((segment) => segment !== "");
}

/** Quote-aware whitespace split; enough to read the program name and its flags. */
function tokenize(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  for (const char of segment) {
    if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current !== "") tokens.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current !== "") tokens.push(current);
  return tokens;
}

function classifySegment(segment: string): CommandClassification {
  const bare = stripQuoted(segment);
  if (REDIRECTION.test(bare)) return { kind: "mutating", reason: "output redirection" };
  if (SUBSTITUTION.test(bare)) return { kind: "unknown", reason: "command substitution" };
  if (ABSOLUTE_PATH.test(bare)) return { kind: "unknown", reason: "path outside the workspace" };
  if (PARENT_TRAVERSAL.test(bare)) return { kind: "unknown", reason: "parent directory traversal" };

  const tokens = tokenize(segment);
  const head = tokens[0]?.toLowerCase();
  if (!head) return { kind: "unknown", reason: "empty segment" };
  if (head === "sudo") return { kind: "unknown", reason: "sudo is never auto-approved" };

  if (head === "git") {
    const sub = tokens[1]?.toLowerCase();
    if (sub && READ_ONLY_GIT.has(sub)) return { kind: "read-only", reason: `git ${sub}` };
    return { kind: "mutating", reason: `git ${sub ?? "(no subcommand)"} can write` };
  }

  if (head === "node") {
    const rest = tokens.slice(1);
    const versionOnly = rest.length > 0 && rest.every((token) => token === "--version" || token === "-v");
    return versionOnly
      ? { kind: "read-only", reason: "node --version" }
      : { kind: "mutating", reason: "node runs code" };
  }

  if (head === "npm" || head === "pnpm" || head === "yarn") {
    const sub = tokens[1]?.toLowerCase();
    if (sub === "ls" || sub === "list") return { kind: "read-only", reason: `${head} ${sub}` };
    return { kind: "mutating", reason: `${head} ${sub ?? "(no subcommand)"} can write or run scripts` };
  }

  if (READ_ONLY_SIMPLE.has(head)) {
    const writing = tokens.slice(1).find((token) => WRITING_FLAGS.has(token.toLowerCase()));
    if (writing) return { kind: "mutating", reason: `${head} ${writing} writes` };
    return { kind: "read-only", reason: head };
  }

  if (MUTATING_SIMPLE.has(head)) return { kind: "mutating", reason: `${head} writes` };
  return { kind: "unknown", reason: `not on the read-only list: ${head}` };
}

/**
 * `read-only` only when every segment is read-only; the first `mutating` wins over
 * `unknown`, and both are refusals for `auto-read`.
 */
export function classifyBashCommand(command: string): CommandClassification {
  const text = command.trim();
  if (text === "") return { kind: "unknown", reason: "empty command" };
  if (SUBSTITUTION.test(text)) return { kind: "unknown", reason: "command substitution" };

  const segments = splitCommandSegments(text);
  if (segments.length === 0) return { kind: "unknown", reason: "empty command" };

  const classified = segments.map((segment) => ({ segment, ...classifySegment(segment) }));
  const mutating = classified.find((entry) => entry.kind === "mutating");
  if (mutating) return { kind: "mutating", reason: `${mutating.segment}: ${mutating.reason}` };
  const unknown = classified.find((entry) => entry.kind === "unknown");
  if (unknown) return { kind: "unknown", reason: `${unknown.segment}: ${unknown.reason}` };
  return { kind: "read-only", reason: classified.map((entry) => entry.reason).join(" | ") };
}
