/**
 * One place for line-ending handling, because every file tool has to agree.
 *
 * `core.autocrlf` on Windows means a checkout can be CRLF while the model (and
 * every diff it produces) speaks LF. Matching bytes exactly would then fail for
 * a reason that has nothing to do with the edit, so the tools compare normalized
 * text and write the file back in the line ending it already had.
 */
export type Eol = "\n" | "\r\n";

/** The file's first line ending; `undefined` for a file without one. */
export function detectEol(text: string): Eol | undefined {
  const index = text.indexOf("\n");
  if (index < 0) return undefined;
  return index > 0 && text[index - 1] === "\r" ? "\r\n" : "\n";
}

/**
 * CRLF to LF only: a lone `\r` is content, not a line ending, and is left alone.
 */
export function normalizeEol(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

/** Writes LF text back in `eol`; a lone `\r` inside the text is preserved. */
export function applyEol(text: string, eol: Eol | undefined): string {
  if (eol !== "\r\n") return text;
  return text.replace(/\n/g, "\r\n");
}
