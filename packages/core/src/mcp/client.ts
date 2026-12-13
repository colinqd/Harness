import { HarnessError } from "../errors.js";
import { HttpChannel } from "./http.js";
import { normalizeToolResult, type McpChannel } from "./jsonrpc.js";
import { StdioChannel } from "./stdio.js";
import type { McpServerConfig, McpToolInfo } from "./types.js";

export const DEFAULT_MCP_TIMEOUT_MS = 30_000;
const PROTOCOL_VERSION = "2024-11-05";

export interface McpClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Test seam: supply a channel instead of spawning/fetching. */
  channel?: McpChannel;
}

/** initialize -> tools/list -> tools/call, over whichever channel the config names. */
export class McpClient {
  private readonly timeoutMs: number;
  private channel?: McpChannel;
  private connected = false;

  constructor(
    private readonly server: McpServerConfig,
    private readonly options: McpClientOptions = {},
  ) {
    this.timeoutMs = server.timeoutMs ?? options.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
  }

  get name(): string {
    return this.server.name;
  }

  async connect(): Promise<{ tools: McpToolInfo[]; serverInfo?: unknown }> {
    this.channel = this.options.channel ?? this.openChannel();
    const initialized = await this.channel.request(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "harness", version: "0.1.0" },
      },
      this.timeoutMs,
    );
    await this.channel.notify("notifications/initialized", {}, this.timeoutMs);
    this.connected = true;
    const tools = await this.listTools();
    return { tools, serverInfo: (initialized as { serverInfo?: unknown } | undefined)?.serverInfo };
  }

  async listTools(): Promise<McpToolInfo[]> {
    const result = await this.requireChannel().request("tools/list", {}, this.timeoutMs);
    const list = (result as { tools?: unknown } | undefined)?.tools;
    if (!Array.isArray(list)) {
      throw new HarnessError(`mcp server ${this.server.name} returned no tool list`, "mcp_bad_response");
    }
    return list
      .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
      .filter((item) => typeof item.name === "string" && item.name !== "")
      .map((item) => ({
        name: String(item.name),
        description: typeof item.description === "string" ? item.description : "",
        inputSchema:
          typeof item.inputSchema === "object" && item.inputSchema !== null
            ? (item.inputSchema as Record<string, unknown>)
            : { type: "object", properties: {} },
      }));
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    timeoutMs = this.timeoutMs,
  ): Promise<{ content: string; isError: boolean; structured?: unknown }> {
    const result = await this.requireChannel().request("tools/call", { name, arguments: args }, timeoutMs);
    return normalizeToolResult(result);
  }

  async close(): Promise<void> {
    this.connected = false;
    await this.channel?.close();
  }

  private requireChannel(): McpChannel {
    if (!this.channel) {
      throw new HarnessError(`mcp server ${this.server.name} is not connected`, "mcp_not_connected");
    }
    return this.channel;
  }

  private openChannel(): McpChannel {
    if (this.server.transport === "http") {
      return new HttpChannel(this.server, {
        ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
      });
    }
    return new StdioChannel(this.server);
  }
}
