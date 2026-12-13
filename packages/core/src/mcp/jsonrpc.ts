import { HarnessError } from "../errors.js";

/** One JSON-RPC 2.0 request/response channel (stdio lines or HTTP POSTs). */
export interface McpChannel {
  request(method: string, params: unknown, timeoutMs: number): Promise<unknown>;
  notify(method: string, params: unknown, timeoutMs: number): Promise<void>;
  close(): Promise<void>;
}

export interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export function rpcId(value: unknown): number | undefined {
  const id = (value as { id?: unknown } | null)?.id;
  return typeof id === "number" ? id : undefined;
}

/** Turns a JSON-RPC error object into a HarnessError the CLI can explain. */
export function rpcError(server: string, method: string, error: { code?: number; message?: string } | undefined): HarnessError {
  return new HarnessError(
    `mcp server ${server} failed ${method}: ${error?.message ?? "unknown error"}${error?.code !== undefined ? ` (code ${error.code})` : ""}`,
    "mcp_rpc_error",
  );
}

export function timeoutError(server: string, method: string, timeoutMs: number): HarnessError {
  return new HarnessError(`mcp server ${server} did not answer ${method} within ${timeoutMs}ms`, "mcp_timeout");
}

/** Flattens an MCP `tools/call` result into the ToolResult shape used in the loop. */
export function normalizeToolResult(result: unknown): { content: string; isError: boolean; structured?: unknown } {
  const record = (result ?? {}) as Record<string, unknown>;
  const blocks = Array.isArray(record.content) ? record.content : [];
  const parts: string[] = [];
  for (const block of blocks) {
    if (typeof block !== "object" || block === null) continue;
    const item = block as Record<string, unknown>;
    if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
    else if (typeof item.type === "string") parts.push(`[${item.type}]`);
  }
  if (parts.length === 0 && typeof record.content === "string") parts.push(record.content);
  if (parts.length === 0 && record.structuredContent !== undefined) {
    parts.push(JSON.stringify(record.structuredContent));
  }
  return {
    content: parts.length > 0 ? parts.join("\n") : "(mcp tool returned no content)",
    isError: record.isError === true,
    ...(record.structuredContent !== undefined ? { structured: record.structuredContent } : {}),
  };
}
