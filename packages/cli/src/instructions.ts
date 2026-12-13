import { loadConfig, loadInstructions, type LoadedInstructions } from "@harness/core";

export const INSTRUCTIONS_USAGE = [
  "usage: harness instructions [--cwd <dir>] [--budget <tokens>] [<path>]",
  "",
  "  Prints the instruction layers that would be injected for a workspace path,",
  "  with each layer's source, priority and token cost, plus truncated layers",
  "  and the skill index.",
  "",
].join("\n");

export function formatInstructions(
  loaded: LoadedInstructions,
  workspace: string,
  targetPath?: string,
): string {
  const lines = [
    `workspace ${workspace}`,
    `path      ${targetPath ?? "(none)"}`,
    `budget    ${loaded.budgetTokens} tokens, used ${loaded.tokens} tokens`,
    "layers:",
  ];
  for (const layer of loaded.layers) {
    lines.push(
      `  ${layer.label.padEnd(44)} priority=${String(layer.priority).padEnd(3)} ${layer.tokens} tokens`,
    );
  }
  if (loaded.skipped.length === 0) {
    lines.push("truncated: none");
  } else {
    lines.push("truncated:");
    for (const item of loaded.skipped) {
      lines.push(`  ${item.label} (${item.tokens} tokens, over budget)`);
    }
  }
  lines.push(
    `skills: ${loaded.skills.length}${
      loaded.skills.length > 0 ? ` (${loaded.skills.map((skill) => skill.name).join(", ")})` : ""
    }`,
  );
  for (const skill of loaded.skills) {
    const when = skill.when && skill.when.length > 0 ? ` when=${skill.when.join(",")}` : "";
    const relevant = skill.relevant ? " 【相关】" : "";
    lines.push(`  ${skill.name.padEnd(20)} source=${skill.source.padEnd(9)}${when}${relevant}`);
  }
  if (loaded.invalidSkills.length > 0) {
    lines.push(`skill problems: ${loaded.invalidSkills.length}`);
    for (const item of loaded.invalidSkills) {
      lines.push(`  ${item.path}  ${item.reason} (${item.code})`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export async function runInstructionsCommand(argv: string[]): Promise<number> {
  let cwd: string | undefined;
  let budget: number | undefined;
  let targetPath: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--help" || token === "-h") {
      process.stdout.write(INSTRUCTIONS_USAGE);
      return 0;
    }
    if (token === "--cwd") {
      cwd = argv[index + 1];
      index += 1;
      if (!cwd) {
        process.stderr.write("error: --cwd requires a directory\n");
        return 2;
      }
      continue;
    }
    if (token.startsWith("--cwd=")) {
      cwd = token.slice("--cwd=".length);
      continue;
    }
    if (token === "--budget") {
      budget = Number(argv[index + 1]);
      index += 1;
      continue;
    }
    if (token.startsWith("--budget=")) {
      budget = Number(token.slice("--budget=".length));
      continue;
    }
    if (token.startsWith("-")) {
      process.stderr.write(`error: unknown option ${token}\n\n${INSTRUCTIONS_USAGE}`);
      return 2;
    }
    targetPath = token;
  }

  if (budget !== undefined && (!Number.isFinite(budget) || budget < 1)) {
    process.stderr.write("error: --budget must be a positive number\n");
    return 2;
  }

  const config = loadConfig({ ...(cwd ? { workspace: cwd } : {}) });
  const loaded = loadInstructions({
    workspace: config.workspace,
    ...(targetPath ? { targetPath } : {}),
    ...(budget !== undefined ? { budgetTokens: budget } : {}),
  });
  process.stdout.write(formatInstructions(loaded, config.workspace, targetPath));
  return 0;
}
