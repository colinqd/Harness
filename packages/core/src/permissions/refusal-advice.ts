/**
 * What to tell someone whose shell command was refused unattended.
 *
 * "Add the command prefix to allowedCommands" is true and useless: the reader has
 * to guess the prefix, and the guess can be actively harmful. A refusal that says
 * `add "del tests\\_parent_verify.test.js" to allowedCommands` invites them to
 * allowlist deleting a file, and `add "node -e" to allowedCommands` invites them
 * to allowlist arbitrary code. Both are commands a model runs while exploring,
 * not commands a project wants pre-approved, so they get their own advice.
 */
import { splitCommandWords, suggestCommandPrefix } from "./allowed-commands.js";
import { stripQuoted } from "../tools/shell.js";

export type CommandAdvice =
  | { kind: "prefix"; prefix: string; hint: string }
  | { kind: "destructive"; hint: string }
  | { kind: "code"; hint: string }
  | { kind: "composed"; hint: string };

/** Programs whose whole job is moving or destroying files. */
const DESTRUCTIVE = new Set(["del", "erase", "rm", "rmdir", "rd", "mv", "move", "format", "shred", "truncate", "dd"]);
/** `git` subcommands that throw work away; `git rm` is covered by the set above. */
const DESTRUCTIVE_GIT = new Set(["reset", "clean", "restore"]);

/** `git checkout -- <path>` discards edits; `git checkout -b` only changes branches. */
function isDestructiveGit(words: readonly string[]): boolean {
  const sub = (words[1] ?? "").toLowerCase();
  if (DESTRUCTIVE_GIT.has(sub)) return true;
  return sub === "checkout" && words.slice(2).some((word) => word === "--");
}
/** Interpreters with an inline-code flag: the command text *is* the program. */
const INTERPRETERS = new Set(["node", "deno", "bun", "python", "python3", "py", "perl", "ruby", "php", "powershell", "pwsh", "cmd", "sh", "bash", "zsh"]);
const INLINE_CODE = /^(-[cep]|-command|-encodedcommand|--eval|--print|--command|\/c)$/i;

const DESTRUCTIVE_HINT =
  "this command moves or destroys files, so it is not something to allowlist; use the write/edit tools, or allowlist those tools in allowedTools, instead of shell file operations";
const CODE_HINT =
  "this runs arbitrary code, so allowlisting it would allow anything; if it really must run unattended, put the code in a script file and allowlist \"node <path>\" for that file";
const COMPOSED_HINT =
  "an allowlist entry cannot contain shell composition (; | & > $( ) ) — split it into separate calls";
/** Pipes and chaining: more than one command, so no single entry can cover it. */
const CHAINED = /[;|&]|\$\(/;

export function suggestCommandAdvice(command: string): CommandAdvice {
  const text = command.trim();
  const words = splitCommandWords(text);
  const program = (words[0] ?? "").toLowerCase();
  const unquoted = stripQuoted(text);

  const inlineCode = INTERPRETERS.has(program) && words.slice(1).some((word) => INLINE_CODE.test(word));
  // A redirect is a file operation, not a chain: `echo x > f` has one command in it.
  const destructive = /[<>]/.test(unquoted) || DESTRUCTIVE.has(program) || (program === "git" && isDestructiveGit(words));

  // Chaining comes first, because splitting is the fix regardless of what the
  // pieces are - and when a piece is dangerous, say that too instead of dropping it.
  if (CHAINED.test(unquoted)) {
    const extra = inlineCode ? CODE_HINT : destructive ? DESTRUCTIVE_HINT : undefined;
    return { kind: "composed", hint: extra === undefined ? COMPOSED_HINT : `${COMPOSED_HINT}; also, ${extra}` };
  }
  if (inlineCode) return { kind: "code", hint: CODE_HINT };
  if (destructive) return { kind: "destructive", hint: DESTRUCTIVE_HINT };

  const prefix = suggestCommandPrefix(text);
  if (prefix === undefined) return { kind: "composed", hint: COMPOSED_HINT };
  return { kind: "prefix", prefix, hint: `not allowlisted — add "${prefix}" to allowedCommands to run it unattended` };
}
