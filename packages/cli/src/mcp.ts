import { resolve } from "node:path";
import {
  loadMcpConfig,
  loadMcpTools,
  removeServer,
  saveMcpConfig,
  upsertServer,
  type McpServerConfig,
  type McpServerStatus,
} from "@harness/core";
import { EXIT, describeError, exitCodeFor, hasJsonFlag, writeJsonLine } from "./exit.js";

export const MCP_USAGE = [
  "mcp commands:",
  "  harness mcp list                      every configured server, its status and tool count",
  "  harness mcp tools <server>            tools one server exposes",
  "  harness mcp add --name <n> --command <cmd> [--args a,b] [--env K=V,K2=V2]",
  "  harness mcp add --name <n> --url <url>     (http transport)",
  "  harness mcp remove <server>",
  "",
  "  Config lives in .harness/mcp.json; tools are exposed to the agent as",
  "  mcp__<server>__<tool>. A broken server is reported as failed and never takes",
  "  the other servers or the built-in tools down with it.",
  "",
  "  --json works on list/tools (one line, same shapes as the rest of the CLI).",
  "",
].join("\n");

export interface McpCommandDeps {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

export async function runMcpCommand(argv: string[], deps: McpCommandDeps = {}): Promise<number> {
  const [action, ...rest] = argv;
  const json = hasJsonFlag(rest);
  let cwd = deps.cwd;
  const words: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!;
    if (token === "--json") continue;
    if (token === "--cwd" || token.startsWith("--cwd=")) {
      const value = token.includes("=") ? token.slice(token.indexOf("=") + 1) : rest[(index += 1)];
      if (!value) {
        process.stderr.write(`error: --cwd requires a path\n\n${MCP_USAGE}`);
        return EXIT.usage;
      }
      cwd = value;
      continue;
    }
    words.push(token);
  }
  const workspace = resolve(cwd ?? process.cwd());

  if (action === undefined || action === "help" || action === "--help") {
    process.stdout.write(MCP_USAGE);
    return action === undefined ? EXIT.usage : EXIT.ok;
  }

  try {
    switch (action) {
      case "list": {
        const loaded = await loadMcpTools(workspace, {
          ...(deps.env ? { env: deps.env } : {}),
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        });
        await loaded.close();
        if (json) {
          writeJsonLine({ servers: loaded.servers });
          return EXIT.ok;
        }
        if (loaded.servers.length === 0) {
          process.stdout.write(`(no mcp servers configured in ${workspace}/.harness/mcp.json)\n`);
          return EXIT.ok;
        }
        for (const server of loaded.servers) {
          process.stdout.write(
            [
              server.status.padEnd(8),
              server.name.padEnd(16),
              server.transport.padEnd(5),
              `${server.tools.length} tool${server.tools.length === 1 ? "" : "s"}`,
            ].join("  ") + "\n",
          );
          if (server.error) process.stdout.write(`          ${server.error}\n`);
        }
        return EXIT.ok;
      }
      case "tools": {
        const name = words[0];
        if (!name) {
          process.stderr.write(`error: mcp tools requires a server name\n\n${MCP_USAGE}`);
          return EXIT.usage;
        }
        const status = await connectOne(workspace, name, deps);
        if (json) {
          writeJsonLine({ server: status });
          return status.status === "ok" ? EXIT.ok : EXIT.task;
        }
        if (status.status !== "ok") {
          process.stderr.write(`error: mcp server ${name} is ${status.status}: ${status.error ?? "unknown"}\n`);
          return EXIT.task;
        }
        for (const tool of status.tools) {
          process.stdout.write(`${tool.name}\n  ${tool.description || "(no description)"}\n`);
        }
        if (status.tools.length === 0) process.stdout.write(`(server ${name} exposes no tools)\n`);
        return EXIT.ok;
      }
      case "add": {
        const flags = parseAddFlags(words);
        if (flags.error) {
          process.stderr.write(`error: ${flags.error}\n\n${MCP_USAGE}`);
          return EXIT.usage;
        }
        const config = loadMcpConfig(workspace);
        const path = saveMcpConfig(workspace, upsertServer(config, flags.server));
        process.stdout.write(`added ${flags.server.name} (${flags.server.transport}) to ${path}\n`);
        return EXIT.ok;
      }
      case "remove": {
        const name = words[0];
        if (!name) {
          process.stderr.write(`error: mcp remove requires a server name\n\n${MCP_USAGE}`);
          return EXIT.usage;
        }
        const config = loadMcpConfig(workspace);
        const result = removeServer(config, name);
        if (!result.removed) {
          process.stderr.write(`error: no such mcp server: ${name}\n`);
          return EXIT.task;
        }
        const path = saveMcpConfig(workspace, result.config);
        process.stdout.write(`removed ${name} from ${path}\n`);
        return EXIT.ok;
      }
      default:
        process.stderr.write(`error: unknown mcp command ${action}\n\n${MCP_USAGE}`);
        return EXIT.usage;
    }
  } catch (error) {
    process.stderr.write(`error: ${describeError(error)}\n`);
    return exitCodeFor(error);
  }
}

async function connectOne(workspace: string, name: string, deps: McpCommandDeps): Promise<McpServerStatus> {
  const config = loadMcpConfig(workspace);
  const server = config.servers.find((item) => item.name === name);
  if (!server) {
    throw Object.assign(new Error(`no such mcp server: ${name}`), { code: "mcp_unknown_server" });
  }
  const loaded = await loadMcpTools(workspace, {
    config: { servers: [server] },
    ...(deps.env ? { env: deps.env } : {}),
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });
  await loaded.close();
  return loaded.servers[0]!;
}

interface AddFlags {
  server: McpServerConfig;
  error?: string;
}

function parseAddFlags(argv: string[]): AddFlags {
  let name: string | undefined;
  let transport: "stdio" | "http" = "stdio";
  let command: string | undefined;
  let args: string[] | undefined;
  let url: string | undefined;
  let env: Record<string, string> | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    const [flag, inline] = token.startsWith("--") && token.includes("=")
      ? [token.slice(0, token.indexOf("=")), token.slice(token.indexOf("=") + 1)]
      : [token, undefined];
    const value = (): string | undefined => {
      if (inline !== undefined) return inline;
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) return undefined;
      index += 1;
      return next;
    };
    if (flag === "--name") name = value();
    else if (flag === "--transport") {
      const next = value();
      if (next !== "stdio" && next !== "http") return { server: placeholder(), error: "--transport must be stdio or http" };
      transport = next;
    } else if (flag === "--command") command = value();
    else if (flag === "--url") url = value();
    else if (flag === "--args") args = (value() ?? "").split(",").map((item) => item.trim()).filter((item) => item !== "");
    else if (flag === "--env") {
      env = {};
      for (const pair of (value() ?? "").split(",")) {
        const split = pair.indexOf("=");
        if (split > 0) env[pair.slice(0, split).trim()] = pair.slice(split + 1).trim();
      }
    } else if (token.startsWith("--")) return { server: placeholder(), error: `unknown option ${token}` };
  }

  if (!name) return { server: placeholder(), error: "mcp add requires --name" };
  const server: McpServerConfig = {
    name,
    transport,
    enabled: true,
    ...(command ? { command } : {}),
    ...(args && args.length > 0 ? { args } : {}),
    ...(url ? { url } : {}),
    ...(env && Object.keys(env).length > 0 ? { env } : {}),
  };
  if (transport === "stdio" && !command) return { server, error: "stdio servers need --command" };
  if (transport === "http" && !url) return { server, error: "http servers need --url" };
  return { server };
}

function placeholder(): McpServerConfig {
  return { name: "", transport: "stdio", command: "", enabled: true };
}
