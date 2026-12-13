import { z } from "zod";
import { HarnessError } from "../errors.js";
import type { ToolDefinition, ToolResult } from "../types.js";
import { DEFAULT_MCP_TIMEOUT_MS, McpClient } from "./client.js";
import { loadMcpConfig } from "./config.js";
import type { McpConfig, McpServerConfig, McpServerStatus, McpToolInfo } from "./types.js";

export const MCP_TOOL_PREFIX = "mcp__";

/** External tools are namespaced so a permission rule can match `mcp__github__*`. */
export function mcpToolName(server: string, tool: string): string {
  return `${MCP_TOOL_PREFIX}${sanitize(server)}__${sanitize(tool)}`;
}

export function mcpServerPrefix(server: string): string {
  return `${MCP_TOOL_PREFIX}${sanitize(server)}__`;
}

export interface McpLoadOptions {
  config?: McpConfig;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Test seam: build a client for a server instead of the real transports. */
  clientFor?: (server: McpServerConfig) => McpClient;
  env?: NodeJS.ProcessEnv;
}

export interface LoadedMcp {
  servers: McpServerStatus[];
  tools: ToolDefinition<Record<string, unknown>>[];
  close(): Promise<void>;
}

/**
 * Connects every enabled server and turns its tools into registry entries.
 * One broken server is isolated: its status says `failed`, everything else loads.
 */
export async function loadMcpTools(workspace: string, options: McpLoadOptions = {}): Promise<LoadedMcp> {
  const config = options.config ?? loadMcpConfig(workspace);
  const servers: McpServerStatus[] = [];
  const tools: ToolDefinition<Record<string, unknown>>[] = [];
  const clients: McpClient[] = [];
  const timeoutMs = options.timeoutMs ?? timeoutFromEnv(options.env) ?? DEFAULT_MCP_TIMEOUT_MS;

  for (const server of config.servers) {
    const prefix = mcpServerPrefix(server.name);
    if (server.enabled === false) {
      servers.push({ name: server.name, transport: server.transport, status: "disabled", tools: [], prefix });
      continue;
    }
    const client = options.clientFor
      ? options.clientFor(server)
      : new McpClient(server, {
          timeoutMs,
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        });
    try {
      const { tools: toolList } = await client.connect();
      clients.push(client);
      servers.push({
        name: server.name,
        transport: server.transport,
        status: "ok",
        tools: toolList,
        prefix,
      });
      const serverTimeout = server.timeoutMs ?? timeoutMs;
      for (const tool of toolList) tools.push(toToolDefinition(server, tool, client, serverTimeout));
    } catch (error) {
      await client.close().catch(() => undefined);
      servers.push({
        name: server.name,
        transport: server.transport,
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
        tools: [],
        prefix,
      });
    }
  }

  return {
    servers,
    tools,
    close: async () => {
      for (const client of clients) await client.close().catch(() => undefined);
    },
  };
}

function toToolDefinition(
  server: McpServerConfig,
  tool: McpToolInfo,
  client: McpClient,
  timeoutMs: number,
): ToolDefinition<Record<string, unknown>> {
  const name = mcpToolName(server.name, tool.name);
  return {
    name,
    description: `[mcp:${server.name}] ${tool.description || tool.name}`.trim(),
    // The external schema is passed through untouched: harness does not know its shape.
    inputSchema: z.record(z.string(), z.unknown()),
    risk: "high",
    capabilities: ["network"],
    idempotent: false,
    async execute(args, ctx): Promise<ToolResult> {
      try {
        const result = await client.callTool(tool.name, args ?? {}, timeoutMs);
        void ctx;
        return {
          content: result.content,
          isError: result.isError,
          metadata: { mcpServer: server.name, mcpTool: tool.name },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = (error as { code?: string } | null)?.code;
        return {
          content: `${message}`,
          isError: true,
          metadata: { mcpServer: server.name, mcpTool: tool.name, ...(code ? { mcpErrorCode: code } : {}) },
        };
      }
    },
  };
}

/** A tool name can be namespaced only if it survives the prefix rule. */
export function parseMcpToolName(name: string): { server: string; tool: string } | undefined {
  if (!name.startsWith(MCP_TOOL_PREFIX)) return undefined;
  const rest = name.slice(MCP_TOOL_PREFIX.length);
  const split = rest.indexOf("__");
  if (split <= 0 || split === rest.length - 2) return undefined;
  return { server: rest.slice(0, split), tool: rest.slice(split + 2) };
}

export function sanitize(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]/g, "_");
  return cleaned === "" ? "server" : cleaned;
}

function timeoutFromEnv(env: NodeJS.ProcessEnv | undefined): number | undefined {
  const raw = (env ?? process.env).HARNESS_MCP_TIMEOUT_MS;
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 100) {
    throw new HarnessError(`HARNESS_MCP_TIMEOUT_MS must be an integer >= 100, got ${raw}`, "mcp_config_invalid");
  }
  return value;
}
