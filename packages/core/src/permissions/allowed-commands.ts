/**
 * Explicit command grants from `.harness/config.json`:
 *
 *   "allowedCommands": ["npm test", "npm run build", "node --test"]
 *
 * This is a prefix list, not a pattern list. A command is granted when the entry's
 * words are an exact, in-order prefix of the command's words — `npm test` covers
 * `npm test -- --watch`, and nothing else. No globs, no regex, no subcommand
 * inference: the point is that a person wrote down the exact program and its
 * leading arguments, and the run may repeat them unattended.
 *
 * Anything that composes shell syntax (`;`, `|`, `&&`, redirection, `$(...)`,
 * backticks, background `&`) is refused outright, because "npm test" must not
 * silently become "npm test; rm -rf ~".
 */
import { stripQuoted } from "../tools/shell.js";

export interface AllowedCommandMatch {
  /** Index into the configured list, for the audit record. */
  index: number;
  entry: string;
}

const SHELL_COMPOSITION = /[;|&<>]|\$\(|`/;

/** Quote-aware whitespace split, the same reading the shell classifier uses. */
export function splitCommandWords(command: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  for (const char of command) {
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
      if (current !== "") words.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current !== "") words.push(current);
  return words;
}

/**
 * The tightest prefix worth writing down for a command nobody allowlisted yet:
 * the program plus its leading words, minus a trailing path or flag argument.
 *
 * `node --test tests/` → `node --test`, `npm test -- --watch` → `npm test`,
 * `npm run build` → `npm run build`. A refusal quotes this, because "add the
 * command prefix to allowedCommands" left the reader to guess which prefix.
 *
 * `undefined` when the command composes shell syntax: no allowlist entry can
 * cover it, so pointing at the file would be advice that cannot work.
 */
export function suggestCommandPrefix(command: string): string | undefined {
  const text = command.trim();
  if (text === "") return undefined;
  if (SHELL_COMPOSITION.test(stripQuoted(text))) return undefined;
  const words = splitCommandWords(text);
  if (words.length === 0) return undefined;
  let end = words.length;
  while (end > 2) {
    const last = words[end - 1]!;
    const pathLike = /[/\\]/.test(last) || /\.(?:[cm]?[jt]sx?|json|snap)$/i.test(last);
    // Trailing paths and flags narrow the entry; the first argument is kept even
    // when it looks like a flag, because "node --test" must never shrink to a bare
    // "node" — that would allow every script in the repository.
    if (!pathLike && !last.startsWith("-")) break;
    end -= 1;
  }
  return words.slice(0, end).join(" ");
}

/** `undefined` when nothing matches; the first matching entry wins. */
export function matchAllowedCommand(command: string, allowed: readonly string[] | undefined): AllowedCommandMatch | undefined {
  if (!allowed || allowed.length === 0) return undefined;
  const text = command.trim();
  if (text === "") return undefined;
  // Composition outside quotes means the command is more than the prefix says.
  if (SHELL_COMPOSITION.test(stripQuoted(text))) return undefined;

  const words = splitCommandWords(text);
  if (words.length === 0) return undefined;

  for (const [index, entry] of allowed.entries()) {
    const entryWords = splitCommandWords(entry);
    if (entryWords.length === 0) continue;
    // An entry that itself composes shell syntax is a configuration mistake, not a grant.
    if (SHELL_COMPOSITION.test(stripQuoted(entry))) continue;
    if (entryWords.length > words.length) continue;
    const matches = entryWords.every((word, position) => words[position] === word);
    if (matches) return { index, entry };
  }
  return undefined;
}
