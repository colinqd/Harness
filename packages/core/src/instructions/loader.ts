import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { estimateTextTokens } from "../context/manager.js";
import { selectMemories } from "../memory/select.js";
import { DEFAULT_MEMORY_BUDGET, type MemoryEntry } from "../memory/types.js";
import { HarnessError } from "../errors.js";
import {
  BUILTIN_INSTRUCTIONS,
  DEFAULT_INSTRUCTION_BUDGET,
  type InstructionLayer,
  type InstructionSource,
  type LoadedInstructions,
  type SkillIndexEntry,
  type SkippedInstruction,
} from "./types.js";

export interface LoadInstructionsOptions {
  workspace: string;
  /** Workspace-relative path of the operation being prepared, e.g. "src/api/users.ts". */
  targetPath?: string;
  globalPath?: string;
  sessionInstructions?: string[];
  budgetTokens?: number;
  skillsDir?: string;
  /** Long-lived memory entries to inject as their own layer. */
  memory?: MemoryLayerOptions;
}

export interface MemoryLayerOptions {
  entries: MemoryEntry[];
  query?: string;
  tags?: string[];
  budgetTokens?: number;
}

interface RuleFile {
  path: string;
  relativePath: string;
  content: string;
  patterns: string[];
}

const SESSION_PRIORITY = 100;

export function loadInstructions(options: LoadInstructionsOptions): LoadedInstructions {
  const workspace = resolve(options.workspace);
  const budgetTokens = normalizeBudget(options.budgetTokens ?? DEFAULT_INSTRUCTION_BUDGET);
  const layers: InstructionLayer[] = [];

  if (options.sessionInstructions && options.sessionInstructions.length > 0) {
    const content = options.sessionInstructions.map((item) => item.trim()).filter((item) => item !== "").join("\n\n");
    if (content !== "") {
      layers.push(makeLayer("session", "session instructions", content, SESSION_PRIORITY));
    }
  }

  // Memory sits above project files: it is the user's standing preference, but a
  // session instruction still overrides it.
  const memory = options.memory;
  if (memory && memory.entries.length > 0) {
    const selection = selectMemories(memory.entries, {
      budgetTokens: memory.budgetTokens ?? DEFAULT_MEMORY_BUDGET,
      ...(memory.query ? { query: memory.query } : {}),
      ...(memory.tags ? { tags: memory.tags } : {}),
    });
    if (selection.entries.length > 0) {
      layers.push(
        makeLayer(
          "memory",
          `memory (${selection.entries.length} entries${selection.omitted > 0 ? `, ${selection.omitted} omitted` : ""})`,
          selection.text,
          90,
        ),
      );
    }
  }

  for (const file of collectNestedAgents(workspace, options.targetPath)) {
    const relativePath = toRelative(workspace, file);
    layers.push(
      makeLayer("directory", `directory ${relativePath}`, readText(file), 80 + depthOf(relativePath)),
    );
  }

  for (const rule of collectMatchedRules(workspace, options.targetPath)) {
    layers.push(makeLayer("rule", `rule ${rule.relativePath}`, rule.content, 78));
  }

  const projectAgents = join(workspace, "AGENTS.md");
  if (existsSync(projectAgents)) {
    layers.push(makeLayer("project", "project AGENTS.md", readText(projectAgents), 70));
  }

  const globalPath = options.globalPath ?? join(homedir(), ".harness", "AGENTS.md");
  if (existsSync(globalPath)) {
    layers.push(makeLayer("global", `global ${displayPath(globalPath)}`, readText(globalPath), 60));
  }

  layers.push(makeLayer("default", "built-in default", BUILTIN_INSTRUCTIONS, 10));

  const selected = selectWithinBudget(layers, budgetTokens);
  const skills = listSkills(workspace, options.skillsDir);
  const text = renderInstructions(selected.layers, selected.skipped, budgetTokens, skills);

  return {
    layers: selected.layers,
    skipped: selected.skipped,
    text,
    tokens: selected.layers.reduce((total, layer) => total + layer.tokens, 0),
    budgetTokens,
    skills,
  };
}

export function listSkills(workspace: string, skillsDir?: string): SkillIndexEntry[] {
  const root = resolve(skillsDir ?? join(workspace, "skills"));
  if (!existsSync(root)) return [];
  const entries: SkillIndexEntry[] = [];
  for (const name of readdirSync(root).sort()) {
    const file = join(root, name, "SKILL.md");
    if (!existsSync(file)) continue;
    const parsed = parseFrontmatter(readText(file));
    const fallback = fallbackSkillMeta(parsed.body);
    entries.push({
      name: parsed.name ?? name,
      description: parsed.description ?? fallback.description ?? "",
      path: file,
    });
  }
  return entries;
}

export function loadSkill(
  workspace: string,
  name: string,
  skillsDir?: string,
): { entry: SkillIndexEntry; content: string } {
  const entry = listSkills(workspace, skillsDir).find((item) => item.name === name);
  if (!entry) throw new HarnessError(`unknown skill: ${name}`, "skill_not_found");
  return { entry, content: readText(entry.path) };
}

export function matchesGlob(pattern: string, path: string): boolean {
  const normalizedPattern = pattern.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  const normalizedPath = path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  let source = "";
  for (let index = 0; index < normalizedPattern.length; index += 1) {
    const char = normalizedPattern[index]!;
    const next = normalizedPattern[index + 1];
    if (char === "*" && next === "*") {
      source += ".*";
      index += 1;
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`).test(normalizedPath);
}

function collectNestedAgents(workspace: string, targetPath?: string): string[] {
  if (!targetPath || targetPath.trim() === "") return [];
  const resolved = resolve(workspace, targetPath);
  if (!isInside(workspace, resolved)) return [];
  const start = existsSync(resolved) && statSync(resolved).isDirectory() ? resolved : dirname(resolved);
  if (!isInside(workspace, start) || start === workspace) return [];

  const found: string[] = [];
  let current = start;
  while (current !== workspace && isInside(workspace, current)) {
    const candidate = join(current, "AGENTS.md");
    if (existsSync(candidate)) found.push(candidate);
    current = dirname(current);
  }
  return found;
}

function collectMatchedRules(workspace: string, targetPath?: string): RuleFile[] {
  const root = join(workspace, ".harness", "rules");
  if (!existsSync(root)) return [];
  const normalizedTarget = normalizeRelative(targetPath);
  const rules: RuleFile[] = [];
  for (const name of readdirSync(root).sort()) {
    if (!name.endsWith(".md")) continue;
    const file = join(root, name);
    const parsed = parseFrontmatter(readText(file));
    const patterns = parsed.paths;
    if (!patterns || patterns.length === 0) continue;
    if (!normalizedTarget) continue;
    if (!patterns.some((pattern) => matchesGlob(pattern, normalizedTarget))) continue;
    rules.push({
      path: file,
      relativePath: toRelative(workspace, file),
      content: parsed.body,
      patterns,
    });
  }
  return rules;
}

function selectWithinBudget(
  layers: InstructionLayer[],
  budgetTokens: number,
): { layers: InstructionLayer[]; skipped: SkippedInstruction[] } {
  const ordered = [...layers].sort((a, b) => b.priority - a.priority);
  const selected: InstructionLayer[] = [];
  const skipped: SkippedInstruction[] = [];
  let used = 0;
  for (const layer of ordered) {
    if (used + layer.tokens <= budgetTokens) {
      selected.push(layer);
      used += layer.tokens;
      continue;
    }
    skipped.push({
      source: layer.source,
      label: layer.label,
      ...(layer.path ? { path: layer.path } : {}),
      tokens: layer.tokens,
      reason: "budget",
    });
  }
  return { layers: selected, skipped };
}

function renderInstructions(
  layers: InstructionLayer[],
  skipped: SkippedInstruction[],
  budgetTokens: number,
  skills: SkillIndexEntry[],
): string {
  const used = layers.reduce((total, layer) => total + layer.tokens, 0);
  const blocks: string[] = [`# Instructions (harness)`, `budget ${budgetTokens} tokens, used ${used} tokens`];
  for (const layer of layers) {
    blocks.push(`## ${layer.label}`, layer.content.trim());
  }
  if (skipped.length > 0) {
    blocks.push("## truncated");
    for (const item of skipped) {
      blocks.push(`- not loaded: ${item.label} (${item.tokens} tokens, over budget); source=${item.source}`);
    }
  }
  if (skills.length > 0) {
    blocks.push("## skills index (load on demand)");
    for (const skill of skills) {
      blocks.push(`- ${skill.name}: ${skill.description} (${displayPath(skill.path)})`);
    }
  }
  return blocks.join("\n\n");
}

function makeLayer(source: InstructionSource, label: string, content: string, priority: number): InstructionLayer {
  const trimmed = content.trim();
  return {
    source,
    label,
    content: trimmed,
    priority,
    tokens: estimateTextTokens(trimmed),
  };
}

function parseFrontmatter(text: string): { body: string; paths?: string[]; name?: string; description?: string } {
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) return { body: text };
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { body: text };
  const body = text.slice(match[0].length);
  const result: { body: string; paths?: string[]; name?: string; description?: string } = { body };
  const lines = match[1]!.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const pair = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!pair) continue;
    const key = pair[1]!;
    const value = pair[2]!.trim();
    if (key === "paths") {
      if (value.startsWith("[") && value.endsWith("]")) {
        result.paths = value
          .slice(1, -1)
          .split(",")
          .map((item) => unquote(item.trim()))
          .filter((item) => item !== "");
      } else if (value === "") {
        const list: string[] = [];
        while (index + 1 < lines.length) {
          const next = lines[index + 1]!.match(/^\s*-\s*(.+)$/);
          if (!next) break;
          list.push(unquote(next[1]!.trim()));
          index += 1;
        }
        result.paths = list;
      } else {
        result.paths = [unquote(value)];
      }
    } else if (key === "name") {
      result.name = unquote(value);
    } else if (key === "description") {
      result.description = unquote(value);
    }
  }
  return result;
}

function fallbackSkillMeta(body: string): { description?: string } {
  const lines = body.split(/\r?\n/);
  const headingIndex = lines.findIndex((line) => line.startsWith("# "));
  if (headingIndex < 0) return {};
  const paragraph = lines
    .slice(headingIndex + 1)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return paragraph.length > 0 ? { description: paragraph[0] } : {};
}

function normalizeBudget(value: number): number {
  if (!Number.isFinite(value) || value < 1) {
    throw new HarnessError(`invalid instruction budget: ${value}`, "instructions_budget");
  }
  return Math.floor(value);
}

function normalizeRelative(targetPath?: string): string | undefined {
  if (!targetPath || targetPath.trim() === "") return undefined;
  return targetPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function toRelative(workspace: string, file: string): string {
  return relative(workspace, file).split(sep).join("/");
}

function depthOf(relativePath: string): number {
  return relativePath.split("/").length - 1;
}

function isInside(workspace: string, path: string): boolean {
  const rel = relative(workspace, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function readText(path: string): string {
  return readFileSync(path, "utf8");
}

function displayPath(path: string): string {
  const home = homedir();
  return path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}
