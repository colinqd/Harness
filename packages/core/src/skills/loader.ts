import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { HarnessError } from "../errors.js";
import { matchesGlob } from "./glob.js";
import {
  SKILL_SOURCES,
  type DiscoverSkillsOptions,
  type DiscoveredSkills,
  type InvalidSkill,
  type SkillIndexEntry,
  type SkillSource,
} from "./types.js";

export const SKILL_FILE = "SKILL.md";

interface SkillRoot {
  source: SkillSource;
  dir: string;
}

interface Parsed {
  name?: string;
  description?: string;
  when?: string[];
  allowedTools?: string[];
  body: string;
}

/**
 * Discovery order is the contract: a repository can override the shared global
 * skill of the same name without deleting either file.
 */
function skillRoots(options: DiscoverSkillsOptions): SkillRoot[] {
  if (options.skillsDir) return [{ source: "workspace", dir: resolve(options.skillsDir) }];
  const workspace = resolve(options.workspace);
  return [
    { source: "workspace", dir: join(workspace, ".harness", "skills") },
    { source: "repo", dir: join(workspace, "skills") },
    { source: "global", dir: join(options.home ?? homedir(), ".harness", "skills") },
  ];
}

function readText(path: string): string {
  return readFileSync(path, "utf8");
}

const FIELD_ALIASES: Record<string, "when" | "allowedTools" | "name" | "description"> = {
  name: "name",
  description: "description",
  when: "when",
  "allowed-tools": "allowedTools",
  allowedTools: "allowedTools",
};

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && (trimmed[0] === '"' || trimmed[0] === "'") && trimmed.at(-1) === trimmed[0]) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseList(value: string, lines: string[], index: number): { items: string[]; index: number } {
  if (value.startsWith("[") && value.endsWith("]")) {
    return {
      items: value
        .slice(1, -1)
        .split(",")
        .map((item) => unquote(item))
        .filter((item) => item !== ""),
      index,
    };
  }
  if (value === "") {
    const items: string[] = [];
    let cursor = index;
    while (cursor + 1 < lines.length) {
      const next = lines[cursor + 1]!.match(/^\s*-\s*(.+)$/);
      if (!next) break;
      items.push(unquote(next[1]!));
      cursor += 1;
    }
    return { items, index: cursor };
  }
  return { items: [unquote(value)], index };
}

function parseSkill(text: string): { parsed?: Parsed; error?: string } {
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) {
    return { error: "missing frontmatter: the file must start with ---" };
  }
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { error: "frontmatter is not closed with ---" };
  const body = text.slice(match[0].length);
  const parsed: Parsed = { body };
  const lines = match[1]!.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const pair = lines[index]!.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!pair) continue;
    const field = FIELD_ALIASES[pair[1]!];
    if (!field) continue;
    const value = pair[2]!.trim();
    if (field === "name" || field === "description") {
      const unquoted = unquote(value);
      if (unquoted === "") return { error: `missing ${field}` };
      parsed[field] = unquoted;
      continue;
    }
    const list = parseList(value, lines, index);
    index = list.index;
    if (list.items.length === 0) return { error: `missing ${field === "when" ? "when" : "allowed-tools"}` };
    if (field === "when") parsed.when = list.items;
    else parsed.allowedTools = list.items;
  }
  if (parsed.name === undefined) return { error: "missing name" };
  if (parsed.description === undefined) return { error: "missing description" };
  return { parsed };
}

/**
 * Reads every `<root>/<name>/SKILL.md`. A file that cannot be parsed is reported
 * in `invalid` and skipped: one broken skill must not hide the working ones.
 */
export function discoverSkills(options: DiscoverSkillsOptions): DiscoveredSkills {
  const skills: SkillIndexEntry[] = [];
  const invalid: InvalidSkill[] = [];
  const seen = new Set<string>();
  const target = options.targetPath?.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");

  for (const root of skillRoots(options)) {
    if (!existsSync(root.dir)) continue;
    for (const dirName of readdirSync(root.dir).sort()) {
      const file = join(root.dir, dirName, SKILL_FILE);
      if (!existsSync(file)) continue;
      const parsed = parseSkill(readText(file));
      if (!parsed.parsed) {
        invalid.push({ path: file, reason: parsed.error ?? "invalid skill", code: "skill_invalid" });
        continue;
      }
      const meta = parsed.parsed;
      const name = meta.name ?? dirName;
      if (seen.has(name)) continue;
      seen.add(name);
      const matched = target && meta.when ? meta.when.find((pattern) => matchesGlob(pattern, target)) : undefined;
      skills.push({
        name,
        description: meta.description ?? "",
        path: file,
        source: root.source,
        ...(meta.when ? { when: meta.when } : {}),
        ...(meta.allowedTools ? { allowedTools: meta.allowedTools } : {}),
        ...(matched ? { relevant: true, matchedWhen: matched } : {}),
      });
    }
  }
  return { skills, invalid };
}

/** Index only, for callers that do not want the invalid list. */
export function listSkills(workspace: string, skillsDir?: string, targetPath?: string): SkillIndexEntry[] {
  return discoverSkills({
    workspace,
    ...(skillsDir ? { skillsDir } : {}),
    ...(targetPath ? { targetPath } : {}),
  }).skills;
}

export function loadSkill(
  workspace: string,
  name: string,
  skillsDir?: string,
): { entry: SkillIndexEntry; content: string } {
  const found = discoverSkills({ workspace, ...(skillsDir ? { skillsDir } : {}) });
  const entry = found.skills.find((item) => item.name === name);
  if (entry) return { entry, content: parseSkill(readText(entry.path)).parsed?.body ?? "" };
  const broken = found.invalid.find((item) => relativePathTail(item.path) === name);
  if (broken) {
    throw new HarnessError(`cannot load skill ${name}: ${broken.reason} (${describePath(workspace, broken.path)})`, broken.code);
  }
  throw new HarnessError(`unknown skill: ${name}`, "skill_not_found");
}

export function describePath(workspace: string, path: string): string {
  const relativePath = relative(resolve(workspace), path);
  return relativePath.startsWith("..") ? path : relativePath.split("\\").join("/");
}

function relativePathTail(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 2] ?? "";
}

export { SKILL_SOURCES };
export type { SkillIndexEntry, SkillSource, InvalidSkill, DiscoveredSkills, DiscoverSkillsOptions };
