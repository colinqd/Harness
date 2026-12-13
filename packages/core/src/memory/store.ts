import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { HarnessError } from "../errors.js";
import { MEMORY_PATH, memoryEntrySchema, type MemoryAddInput, type MemoryEntry } from "./types.js";

/**
 * Append-only JSONL memory. Every line is one entry; a line that no longer parses
 * (hand-edited, truncated write) is skipped instead of breaking the run.
 */
export class MemoryStore {
  constructor(readonly path: string) {}

  static inWorkspace(workspace: string): MemoryStore {
    return new MemoryStore(join(workspace, ...MEMORY_PATH));
  }

  list(): MemoryEntry[] {
    if (!existsSync(this.path)) return [];
    const entries: MemoryEntry[] = [];
    for (const line of readFileSync(this.path, "utf8").split(/\r?\n/)) {
      if (line.trim() === "") continue;
      const entry = parseLine(line);
      if (entry) entries.push(entry);
    }
    return entries.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  add(input: MemoryAddInput): MemoryEntry {
    const text = input.text.trim();
    if (text === "") throw new HarnessError("memory text must not be empty", "memory_invalid");
    const entry: MemoryEntry = {
      id: `mem-${randomBytes(4).toString("hex")}`,
      text,
      tags: normalizeTags(input.tags ?? []),
      createdAt: (input.now ?? new Date()).toISOString(),
      source: input.source ?? "cli",
    };
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, `${JSON.stringify(entry)}\n`, "utf8");
    return entry;
  }

  forget(id: string): boolean {
    const entries = this.list();
    const kept = entries.filter((entry) => entry.id !== id);
    if (kept.length === entries.length) return false;
    const temporary = `${this.path}.tmp`;
    writeFileSync(temporary, kept.map((entry) => `${JSON.stringify(entry)}\n`).join(""), "utf8");
    renameSync(temporary, this.path);
    return true;
  }

  search(query: string): MemoryEntry[] {
    const needle = query.trim().toLowerCase();
    if (needle === "") return this.list();
    return this.list().filter((entry) => matches(entry, needle));
  }

  byTag(tag: string): MemoryEntry[] {
    const needle = tag.trim().toLowerCase();
    if (needle === "") return this.list();
    return this.list().filter((entry) => entry.tags.some((item) => item.toLowerCase() === needle));
  }
}

export function parseLine(line: string): MemoryEntry | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  const parsed = memoryEntrySchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** Substring match on the text and the tags; no embeddings, by design. */
export function matches(entry: MemoryEntry, needle: string): boolean {
  return entry.text.toLowerCase().includes(needle) || entry.tags.some((tag) => tag.toLowerCase().includes(needle));
}

function normalizeTags(tags: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const tag of tags) {
    const value = tag.trim();
    if (value === "" || seen.has(value.toLowerCase())) continue;
    seen.add(value.toLowerCase());
    result.push(value);
  }
  return result;
}
