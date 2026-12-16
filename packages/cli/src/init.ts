import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { BUILTIN_PRICING, loadConfig } from "@harness/core";

export const INIT_USAGE = [
  "usage: harness init [--cwd <dir>] [--yes] [--force]",
  "",
  "  Writes a minimal .harness skeleton into the workspace:",
  "    .harness/config.json            safety.mode = standard",
  "    .harness/pricing.json           the built-in table, ready to extend",
  "    .harness/AGENTS.md              project rules template",
  "    .harness/skills/example/SKILL.md   a skill with name/description/when",
  "    .harness/plugins/example.mjs    a word_count tool (risk: low)",
  "    .harness/hooks/log-tools.mjs    a preToolUse hook that only logs",
  "    .harness/mcp.json               empty servers array",
  "",
  "  Existing files are left alone unless --force is passed; --yes skips the",
  "  confirmation prompt (required when stdin is not a terminal).",
  "",
].join("\n");

const EXIT = { ok: 0, task: 1, usage: 2 } as const;

export interface InitFile {
  path: string;
  content: string;
}

/** Relative paths only: the writer joins them with the workspace it was given. */
export function initFiles(): InitFile[] {
  const pricing = Object.entries(BUILTIN_PRICING)
    .slice(0, 1)
    .map(([id, price]) => ({ id, price }))[0]!;
  return [
    {
      path: ".harness/config.json",
      content: `{
  "$comment": "allowedCommands lists exact command prefixes that unattended runs (crews, automations) may execute without asking: a command is allowed when the entry's words are an exact prefix of its words, so \\"npm test\\" covers \\"npm test -- --watch\\" and nothing else. The three defaults are test runners, which execute the project's own tests; do not add a bare \\"node\\", because that allows any script. allowedTools lists exact tool names allowed the same way; it stays empty, because spawn_subagent lets a crew delegate work with nobody present and belongs here only with cost and concurrency limits. allowedPaths lists glob paths a branch may touch: the gate refuses to merge anything else, so a stray scratch file cannot ride into main on a green suite. Empty means no check; the three defaults cover the usual source, test and docs trees.",
  "safety": {
    "mode": "standard"
  },
  "allowedPaths": ["src/**", "tests/**", "docs/**"],
  "allowedCommands": ["npm test", "node --test", "npx vitest run"],
  "allowedTools": []
}
`,
    },
    {
      path: ".harness/pricing.json",
      content: `{
  "$comment": "US dollars per million tokens; add one entry per model id under models (input/output/cached), plus an optional fallback for every id without its own entry.",
  "models": {
    "${pricing.id}": {
      "input": ${pricing.price.input},
      "output": ${pricing.price.output},
      "cached": ${pricing.price.cached}
    },
    "gpt-4o-mini": {
      "input": 0.15,
      "output": 0.6,
      "cached": 0.075
    }
  }
}
`,
    },
    {
      path: ".harness/AGENTS.md",
      content: `# project rules

- Run \`pnpm test\` before claiming a change works.
- Keep edits inside the workspace; never print or commit secrets.
- Prefer the repository's existing conventions over new ones.
- Report what you could not verify instead of guessing.
`,
    },
    {
      path: ".harness/skills/example/SKILL.md",
      content: `---
name: example
description: Example skill — replace it with the workflow this repo repeats
when: ["src/**"]
---

# example

1. Read the files the task names.
2. Make the smallest change that satisfies it.
3. Run the tests that cover the change and paste the result.
`,
    },
    {
      path: ".harness/plugins/example.mjs",
      content: `import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";

export const name = "example";

/** Counts whitespace-separated words in one workspace file. */
export const tools = [
  {
    name: "word_count",
    description: "Count the words in a workspace file",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "workspace-relative file" } },
      required: ["path"],
    },
    risk: "low",
    capabilities: ["fs.read"],
    run(args, ctx) {
      const root = resolve(ctx.workspace);
      const target = resolve(root, String(args.path));
      const rel = relative(root, target);
      if (rel.startsWith("..") || isAbsolute(rel)) {
        return { content: "path is outside the workspace: " + String(args.path), isError: true };
      }
      let text;
      try {
        text = readFileSync(target, "utf8");
      } catch (error) {
        return { content: "cannot read " + String(args.path) + ": " + error.message, isError: true };
      }
      const words = text.split(/\\s+/).filter(Boolean).length;
      return { content: words + " words in " + String(args.path) };
    },
  },
];
`,
    },
    {
      path: ".harness/hooks/log-tools.mjs",
      content: `/** Observes tool calls and never blocks one: no deny, no rewrite. */
export const name = "log-tools";

export const events = {
  preToolUse(context) {
    console.error("[hook:log-tools] " + context.tool);
    return undefined;
  },
};
`,
    },
    {
      path: ".harness/mcp.json",
      content: `${JSON.stringify({ servers: [] }, null, 2)}\n`,
    },
  ];
}

export interface InitPlan {
  workspace: string;
  write: InitFile[];
  skipped: InitFile[];
}

export function planInit(workspace: string, options: { force?: boolean } = {}): InitPlan {
  const files = initFiles();
  const existing = files.filter((file) => existsSync(join(workspace, file.path)));
  const keep = options.force ? [] : existing;
  const write = options.force ? files : files.filter((file) => !existing.includes(file));
  return { workspace, write, skipped: keep };
}

export function applyInit(plan: InitPlan): void {
  for (const file of plan.write) {
    const target = join(plan.workspace, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.content, "utf8");
  }
}

const NEXT_STEPS = [
  "next:",
  "  harness doctor                 # node, git, key, gateway, worktree, .harness",
  "  harness skills list            # the example skill should be there",
  "  harness plugins list           # plugin__example__word_count",
  '  harness --headless "word count of README.md"',
  "",
  "keep generated state out of git: add these to .gitignore",
  "  .harness/threads/",
  "  .harness/sessions/",
  "  .harness/gate/",
  "  .harness/automations.log",
  "  (keep .harness/config.json, pricing.json, mcp.json, AGENTS.md, skills/, plugins/, hooks/)",
];

async function askYes(): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise<string>((resolve) => {
      rl.once("line", (line) => resolve(line.trim().toLowerCase()));
      rl.once("close", () => resolve(""));
    });
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

export async function runInitCommand(argv: string[], options: { interactive?: boolean } = {}): Promise<number> {
  let cwd: string | undefined;
  let yes = false;
  let force = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--help" || token === "-h") {
      process.stdout.write(INIT_USAGE);
      return EXIT.ok;
    }
    if (token === "--yes" || token === "-y") {
      yes = true;
      continue;
    }
    if (token === "--force") {
      force = true;
      continue;
    }
    if (token === "--cwd") {
      const value = argv[index + 1];
      index += 1;
      if (!value) {
        process.stderr.write(`error: --cwd requires a directory\n\n${INIT_USAGE}`);
        return EXIT.usage;
      }
      cwd = value;
      continue;
    }
    if (token.startsWith("--cwd=")) {
      cwd = token.slice("--cwd=".length);
      continue;
    }
    process.stderr.write(`error: unknown option ${token}\n\n${INIT_USAGE}`);
    return EXIT.usage;
  }

  const config = loadConfig({ ...(cwd ? { workspace: cwd } : {}) });
  const workspace = config.workspace;
  const plan = planInit(workspace, { force });

  if (plan.write.length === 0) {
    process.stdout.write(
      `${plan.skipped.length} file(s) already present in ${workspace}; nothing to write (use --force to overwrite).\n`,
    );
    return EXIT.ok;
  }

  const preview = [
    `workspace ${workspace}`,
    plan.write.length === 0 ? "no files to write" : `will write ${plan.write.length} file(s):`,
    ...plan.write.map((file) => `  + ${file.path}`),
    ...(plan.skipped.length > 0
      ? [`left alone (exists): ${plan.skipped.length}`, ...plan.skipped.map((file) => `  = ${file.path}`)]
      : []),
  ].join("\n");

  if (!yes) {
    if (options.interactive === false) {
      process.stdout.write(`${preview}\n\nre-run with --yes to write these files.\n`);
      return EXIT.task;
    }
    process.stdout.write(`${preview}\n\nwrite these files? [y/N] `);
  }

  applyInit(plan);
  process.stdout.write(
    [
      `wrote ${plan.write.length} file(s) into ${workspace}`,
      ...plan.write.map((file) => `  + ${file.path}`),
      ...(plan.skipped.length > 0 ? [`left alone: ${plan.skipped.map((file) => file.path).join(", ")}`] : []),
      "",
      ...NEXT_STEPS,
      "",
    ].join("\n"),
  );
  return EXIT.ok;
}
