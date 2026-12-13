import { HarnessError } from "../errors.js";
import { timeoutError, type McpChannel } from "./jsonrpc.js";
import type { McpServerConfig } from "./types.js";

/**
 * MCP streamable HTTP: every request is a POST that may answer with plain JSON or
 * an SSE stream carrying the response. Session state is the `Mcp-Session-Id`
 * header the server hands back on initialize.
 */
export class HttpChannel implements McpChannel {
  private readonly url: string;
  private readonly fetchImpl: typeof fetch;
  private sessionId?: string;
  private protocolVersion?: string;
  private nextId = 1;

  constructor(
    private readonly server: McpServerConfig,
    options: { fetchImpl?: typeof fetch } = {},
  ) {
    if (!server.url) throw new HarnessError(`mcp server ${server.name} has no url`, "mcp_config_invalid");
    this.url = server.url;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const id = this.nextId++;
    const response = await this.post({ jsonrpc: "2.0", id, method, params }, timeoutMs);
    return this.readResult(response, method);
  }

  async notify(method: string, params: unknown, timeoutMs: number): Promise<void> {
    await this.post({ jsonrpc: "2.0", method, params }, timeoutMs);
  }

  async close(): Promise<void> {
    this.sessionId = undefined;
  }

  private async post(body: unknown, timeoutMs: number): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(this.sessionId ? { "mcp-session-id": this.sessionId } : {}),
          ...(this.protocolVersion ? { "mcp-protocol-version": this.protocolVersion } : {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const session = response.headers.get("mcp-session-id");
      if (session) this.sessionId = session;
      if (!response.ok && response.status !== 202) {
        const text = await response.text();
        throw new HarnessError(
          `mcp server ${this.server.name} answered HTTP ${response.status}: ${text.slice(0, 200)}`,
          "mcp_http_error",
        );
      }
      return response;
    } catch (error) {
      if (controller.signal.aborted) throw timeoutError(this.server.name, "http request", timeoutMs);
      if (error instanceof HarnessError) throw error;
      throw new HarnessError(
        `cannot reach mcp server ${this.server.name} at ${this.url}: ${error instanceof Error ? error.message : String(error)}`,
        "mcp_http_error",
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async readResult(response: Response, method: string): Promise<unknown> {
    const text = await response.text();
    if (response.status === 202 || text.trim() === "") return undefined;
    const contentType = response.headers.get("content-type") ?? "";
    const payload = contentType.includes("text/event-stream")
      ? (parseSse(text) ?? parseJson(text, this.server.name))
      : parseJson(text, this.server.name);
    if (payload === undefined) {
      throw new HarnessError(`mcp server ${this.server.name} returned no JSON for ${method}`, "mcp_bad_response");
    }
    if (payload.error) {
      const rpc = payload.error as { message?: string };
      throw new HarnessError(
        `mcp server ${this.server.name} failed ${method}: ${rpc.message ?? "unknown error"}`,
        "mcp_rpc_error",
      );
    }
    if (method === "initialize") {
      const version = (payload.result as { protocolVersion?: unknown } | undefined)?.protocolVersion;
      if (typeof version === "string") this.protocolVersion = version;
    }
    return payload.result;
  }
}

function parseJson(text: string, server: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    throw new HarnessError(`mcp server ${server} returned invalid JSON`, "mcp_bad_response");
  }
}

/** Collects `data:` lines from an SSE stream and returns the last JSON-RPC payload. */
function parseSse(text: string): Record<string, unknown> | undefined {
  let found: Record<string, unknown> | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice("data:".length).trim();
    if (data === "" || data === "[DONE]") continue;
    try {
      const parsed = JSON.parse(data) as unknown;
      if (typeof parsed === "object" && parsed !== null) found = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
  }
  return found;
}
