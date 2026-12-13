import { describePath, discoverSkills, loadSkill, type SkillIndexEntry } from "@harness/core";

export const SKILLS_USAGE = [
  "usage: harness skills [list] [--cwd <dir>] [--path <target>] [--json]",
  "       harness skills show <name> [--cwd <dir>] [--json]",
  "",
  "  Skills are found in this order, a higher root winning a name collision:",
  "    <workspace>/.harness/skills/<name>/SKILL.md",
  "    <workspace>/skills/<name>/SKILL.md",
  "    ~/.harness/skills/<name>/SKILL.md",
  "",
  "  list  name, source, when-globs, description, and any SKILL.md that failed to parse",
  "  show  print the body of one skill (the part after the frontmatter)",
  "",
].join("\n");

const EXIT = { ok: 0, task: 1, usage: 2 } as const;

interface ListJson {
  skills: unknown[];
  invalid: unknown[];
}

function skillRow(skill: SkillIndexEntry, workspace: string): string {
  const when = skill.when && skill.when.length > 0 ? ` when=${skill.when.join(",")}` : "";
  const relevant = skill.relevant ? " 【相关】" : "";
  return (
    `${skill.name.padEnd(20)} ${skill.source.padEnd(9)} ${describePath(workspace, skill.path)}${when}${relevant}` +
    `\n${" ".repeat(20)} ${skill.description}`
  );
}

function jsonSkill(skill: SkillIndexEntry, workspace: string): unknown {
  return {
    name: skill.name,
    description: skill.description,
    source: skill.source,
    path: describePath(workspace, skill.path),
    ...(skill.when ? { when: skill.when } : {}),
    ...(skill.allowedTools ? { allowedTools: skill.allowedTools } : {}),
    relevant: skill.relevant === true,
  };
}

function parseCommon(argv: string[]): {
  cwd?: string;
  targetPath?: string;
  json: boolean;
  show?: string;
  error?: string;
} {
  const result: { cwd?: string; targetPath?: string; json: boolean; show?: string; error?: string } = { json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--cwd") {
      const value = argv[index + 1];
      index += 1;
      if (!value) return { ...result, error: "--cwd requires a directory" };
      result.cwd = value;
      continue;
    }
    if (token.startsWith("--cwd=")) {
      result.cwd = token.slice("--cwd=".length);
      continue;
    }
    if (token === "--path") {
      const value = argv[index + 1];
      index += 1;
      if (!value) return { ...result, error: "--path requires a workspace path" };
      result.targetPath = value;
      continue;
    }
    if (token.startsWith("--path=")) {
      result.targetPath = token.slice("--path=".length);
      continue;
    }
    if (token === "--json") {
      result.json = true;
      continue;
    }
    if (token.startsWith("-")) return { ...result, error: `unknown option ${token}` };
    if (result.show === undefined && token !== "list") {
      result.show = token;
      continue;
    }
    if (result.show !== undefined) return { ...result, error: `unexpected argument ${token}` };
  }
  return result;
}

export async function runSkillsCommand(argv: string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(SKILLS_USAGE);
    return EXIT.ok;
  }
  const action = argv[0] === "show" ? "show" : argv[0] === "list" || argv[0] === undefined ? "list" : "unknown";
  const rest = argv[0] === "show" || argv[0] === "list" ? argv.slice(1) : argv;
  if (action === "unknown") {
    process.stderr.write(`error: unknown skills command ${argv[0]}\n\n${SKILLS_USAGE}`);
    return EXIT.usage;
  }
  const parsed = parseCommon(rest);
  if (parsed.error) {
    process.stderr.write(`error: ${parsed.error}\n\n${SKILLS_USAGE}`);
    return EXIT.usage;
  }

  const workspace = parsed.cwd ?? process.cwd();
  const options = { workspace, ...(parsed.targetPath ? { targetPath: parsed.targetPath } : {}) };

  if (action === "show") {
    if (!parsed.show) {
      process.stderr.write(`error: skills show needs a skill name\n\n${SKILLS_USAGE}`);
      return EXIT.usage;
    }
    try {
      const skill = loadSkill(workspace, parsed.show);
      if (parsed.json) {
        process.stdout.write(
          `${JSON.stringify({
            ...(jsonSkill(skill.entry, workspace) as Record<string, unknown>),
            body: skill.content,
          })}\n`,
        );
        return EXIT.ok;
      }
      process.stdout.write(`${skill.content.trim()}\n`);
      return EXIT.ok;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      const message = error instanceof Error ? error.message : String(error);
      // --json promises one parseable line on stdout, and nothing on failure.
      process.stderr.write(`error: ${code ? `${String(code)}: ` : ""}${message}\n`);
      return EXIT.task;
    }
  }

  const found = discoverSkills(options);
  if (parsed.json) {
    const payload: ListJson = {
      skills: found.skills.map((skill) => jsonSkill(skill, workspace)),
      invalid: found.invalid.map((item) => ({
        path: describePath(workspace, item.path),
        reason: item.reason,
        code: item.code,
      })),
    };
    process.stdout.write(`${JSON.stringify(payload)}\n`);
    return EXIT.ok;
  }
  const lines = [
    `workspace ${workspace}${parsed.targetPath ? ` (target ${parsed.targetPath})` : ""}`,
    `skills: ${found.skills.length}`,
  ];
  for (const skill of found.skills) lines.push(skillRow(skill, workspace));
  if (found.invalid.length > 0) {
    lines.push(`invalid: ${found.invalid.length}`);
    for (const item of found.invalid) {
      lines.push(`  ${describePath(workspace, item.path)}  ${item.reason} (${item.code})`);
    }
  }
  process.stdout.write(`${lines.join("\n")}\n`);
  return EXIT.ok;
}
