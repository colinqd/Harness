import { loadPlugins } from "@harness/core";

export const PLUGINS_USAGE = [
  "usage: harness plugins [list] [--cwd <dir>] [--json]",
  "",
  "  Plugin modules live in <workspace>/.harness/plugins/*.mjs and export",
  "  { name, tools: [{ name, description, parameters, risk, capabilities, run }] }.",
  "  Tools are registered as plugin__<plugin>__<tool> and go through the same",
  "  permission rules and output budget as built-in tools.",
  "",
].join("\n");

const EXIT = { ok: 0, usage: 2 } as const;

export async function runPluginsCommand(argv: string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(PLUGINS_USAGE);
    return EXIT.ok;
  }
  let cwd: string | undefined;
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "list") continue;
    if (token === "--json") {
      json = true;
      continue;
    }
    if (token === "--cwd") {
      const value = argv[index + 1];
      index += 1;
      if (!value) {
        process.stderr.write(`error: --cwd requires a directory\n\n${PLUGINS_USAGE}`);
        return EXIT.usage;
      }
      cwd = value;
      continue;
    }
    if (token.startsWith("--cwd=")) {
      cwd = token.slice("--cwd=".length);
      continue;
    }
    if (token.startsWith("-")) {
      process.stderr.write(`error: unknown option ${token}\n\n${PLUGINS_USAGE}`);
      return EXIT.usage;
    }
    process.stderr.write(`error: unknown plugins command ${token}\n\n${PLUGINS_USAGE}`);
    return EXIT.usage;
  }

  const workspace = cwd ?? process.cwd();
  const loaded = await loadPlugins(workspace);
  if (json) {
    process.stdout.write(
      `${JSON.stringify({
        plugins: loaded.plugins.map((plugin) => ({
          name: plugin.name,
          path: plugin.path,
          status: plugin.status,
          toolCount: plugin.toolCount,
          tools: plugin.tools,
          ...(plugin.error ? { error: plugin.error, code: plugin.code } : {}),
        })),
      })}\n`,
    );
    return EXIT.ok;
  }
  const lines = [`workspace ${workspace}`, `plugins: ${loaded.plugins.length}`, `tools: ${loaded.tools.length}`];
  for (const plugin of loaded.plugins) {
    lines.push(
      `  ${plugin.name.padEnd(16)} ${plugin.status.padEnd(8)} ${String(plugin.toolCount).padStart(2)} tool(s)  ${plugin.path}`,
    );
    if (plugin.error) lines.push(`  ${" ".repeat(16)} ${plugin.error} (${plugin.code})`);
  }
  if (loaded.plugins.length === 0) lines.push(`  none in .harness/plugins`);
  process.stdout.write(`${lines.join("\n")}\n`);
  return EXIT.ok;
}
