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
