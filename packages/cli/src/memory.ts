import { MemoryStore, renderEntry } from "@harness/core";
import { writeJsonLine } from "./exit.js";

export const MEMORY_USAGE = [
  "memory commands:",
  '  harness memory add "<text>" [--tag a,b] [--cwd <dir>]   store one entry',
  "  harness memory list [--tag <tag>]                       list entries (newest last)",
  "  harness memory search <query>                           substring match on text and tags",
  "  harness memory forget <id>                              delete one entry",
  "",
  "  Entries live in .harness/memory/entries.jsonl and are injected into every",
  "  run between session instructions and project AGENTS.md.",
  "",
].join("\n");

export interface MemoryCommandDeps {
  cwd?: string;
  now?: Date;
}

export async function runMemoryCommand(argv: string[], deps: MemoryCommandDeps = {}): Promise<number> {
  const [action, ...rest] = argv;
  if (action === undefined || action === "help" || action === "--help") {
    process.stdout.write(MEMORY_USAGE);
    return action === undefined ? 2 : 0;
  }

  const flags = parseFlags(rest);
  if (flags.error) {
    process.stderr.write(`error: ${flags.error}\n\n${MEMORY_USAGE}`);
    return 2;
  }
  const store = MemoryStore.inWorkspace(flags.cwd ?? deps.cwd ?? process.cwd());

  switch (action) {
    case "add": {
      const text = flags.words.join(" ").trim();
      if (text === "") {
        process.stderr.write('error: memory add requires text, e.g. harness memory add "prefer pnpm 10" --tag tooling\n');
        return 2;
      }
      const entry = store.add({
        text,
        ...(flags.tags.length > 0 ? { tags: flags.tags } : {}),
        ...(deps.now ? { now: deps.now } : {}),
      });
      process.stdout.write(`${entry.id}  ${entry.tags.length > 0 ? entry.tags.map((tag) => `#${tag}`).join(" ") : "(no tags)"}\n`);
      return 0;
    }
    case "list": {
      const entries = flags.tag ? store.byTag(flags.tag) : store.list();
      if (flags.json) {
        writeJsonLine({ entries, path: store.path });
        return 0;
      }
      if (entries.length === 0) {
        process.stdout.write(flags.tag ? `(no entries tagged ${flags.tag})\n` : "(no memory entries)\n");
        return 0;
      }
      for (const entry of entries) process.stdout.write(`${renderEntry(entry)}\n`);
      process.stdout.write(`(${entries.length} entr${entries.length === 1 ? "y" : "ies"} in ${store.path})\n`);
      return 0;
    }
    case "search": {
      const query = flags.words.join(" ").trim();
      if (query === "") {
        process.stderr.write("error: memory search requires a query\n");
        return 2;
      }
      const entries = store.search(query);
      if (entries.length === 0) {
        process.stdout.write(`(no entries match ${JSON.stringify(query)})\n`);
        return 0;
      }
      for (const entry of entries) process.stdout.write(`${renderEntry(entry)}\n`);
      process.stdout.write(`(${entries.length} match${entries.length === 1 ? "" : "es"})\n`);
      return 0;
    }
    case "forget": {
      const id = flags.words[0];
      if (!id) {
        process.stderr.write("error: memory forget requires an id\n");
        return 2;
      }
      const removed = store.forget(id);
      process.stdout.write(removed ? `forgot ${id}\n` : `no such entry: ${id}\n`);
      return removed ? 0 : 1;
    }
    default:
      process.stderr.write(`error: unknown memory command: ${action}\n\n${MEMORY_USAGE}`);
      return 2;
  }
}

interface MemoryFlags {
  words: string[];
  json?: boolean;
  tags: string[];
  tag?: string;
  cwd?: string;
  error?: string;
}

function parseFlags(argv: string[]): MemoryFlags {
  const flags: MemoryFlags = { words: [], tags: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    const inline = token.includes("=") ? token.slice(token.indexOf("=") + 1) : undefined;
    if (token === "--json") {
      flags.json = true;
      continue;
    }
    if (token === "--tag" || token.startsWith("--tag=")) {
      const value = inline ?? argv[(index += 1)];
      if (!value) {
        flags.error = "--tag requires a value";
        continue;
      }
      flags.tags.push(
        ...value
          .split(",")
          .map((tag) => tag.trim())
          .filter((tag) => tag !== ""),
      );
    } else if (token === "--cwd" || token.startsWith("--cwd=")) {
      const value = inline ?? argv[(index += 1)];
      if (!value) flags.error = "--cwd requires a path";
      else flags.cwd = value;
    } else if (token.startsWith("-")) {
      flags.error = `unknown option: ${token}`;
    } else {
      flags.words.push(token);
    }
  }
  flags.tag = flags.tags[0];
  return flags;
}
