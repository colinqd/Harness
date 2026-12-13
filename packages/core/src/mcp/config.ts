import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HarnessError } from "../errors.js";
import { mcpConfigSchema, type McpConfig } from "./types.js";

export const MCP_CONFIG_PATH = [".harness", "mcp.json"] as const;
export const MCP_CONFIG_FILE = MCP_CONFIG_PATH.join("/");

export function mcpConfigPath(workspace: string): string {
  return join(workspace, ...MCP_CONFIG_PATH);
}

/** A missing file is an empty list: most projects have no MCP server configured. */
export function loadMcpConfig(workspace: string): McpConfig {
  const path = mcpConfigPath(workspace);
  if (!existsSync(path)) return { servers: [] };
  return parseMcpConfig(readFileSync(path, "utf8"), MCP_CONFIG_FILE);
}

export function parseMcpConfig(raw: string, label = MCP_CONFIG_FILE): McpConfig {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new HarnessError(
      `${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      "mcp_config_invalid",
    );
  }
  const parsed = mcpConfigSchema.safeParse(value);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new HarnessError(`${label} is invalid: ${details}`, "mcp_config_invalid");
  }
  return parsed.data;
}

/** Writes the whole file; `harness mcp add/remove` is the only writer. */
export function saveMcpConfig(workspace: string, config: McpConfig): string {
  const path = mcpConfigPath(workspace);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return path;
}

/** Upserts by name so `mcp add` twice does not create duplicates. */
export function upsertServer(config: McpConfig, server: McpConfig["servers"][number]): McpConfig {
  const servers = config.servers.filter((item) => item.name !== server.name);
  servers.push(server);
  return { servers };
}

export function removeServer(config: McpConfig, name: string): { config: McpConfig; removed: boolean } {
  const servers = config.servers.filter((item) => item.name !== name);
  return { config: { servers }, removed: servers.length !== config.servers.length };
}
