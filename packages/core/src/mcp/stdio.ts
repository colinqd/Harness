import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { HarnessError } from "../errors.js";
import { rpcError, rpcId, timeoutError, type JsonRpcResponse, type McpChannel } from "./jsonrpc.js";
import type { McpServerConfig } from "./types.js";

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * MCP stdio: one JSON-RPC message per line on the child's stdin/stdout.
 * A dead child fails every pending request instead of leaving the loop waiting.
 */
export class StdioChannel implements McpChannel {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private exited?: string;
  private closed = false;
  private readonly buffer = { value: "" };

  constructor(private readonly server: McpServerConfig) {
    const command = server.command;
    if (!command) throw new HarnessError(`mcp server ${server.name} has no command`, "mcp_config_invalid");
    try {
      this.child = spawn(command, server.args ?? [], {
        env: { ...process.env, ...(server.env ?? {}) },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      throw new HarnessError(
        `cannot start mcp server ${server.name}: ${error instanceof Error ? error.message : String(error)}`,
        "mcp_server_failed",
      );
    }
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onData(chunk));
    this.child.on("error", (error) => this.failAll(`mcp server ${server.name} failed to start: ${error.message}`));
    this.child.on("exit", (code, signal) => {
      this.exited = `mcp server ${server.name} exited (${signal ?? `code ${code ?? "?"}`})`;
      this.failAll(this.exited);
    });
    // stderr is diagnostics only; never let it fill a pipe and block the child.
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", () => undefined);
  }

  request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (this.exited) return Promise.reject(new HarnessError(this.exited, "mcp_server_exited"));
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(timeoutError(this.server.name, method, timeoutMs));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  async notify(method: string, params: unknown): Promise<void> {
    this.write({ jsonrpc: "2.0", method, params });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.failAll(`mcp server ${this.server.name} closed`);
    this.child.stdin.end();
    if (!this.exited) this.child.kill();
  }

  private write(message: unknown): void {
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      this.failAll(`cannot write to mcp server ${this.server.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private onData(chunk: string): void {
    this.buffer.value += chunk;
    let index = this.buffer.value.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.value.slice(0, index).trim();
      this.buffer.value = this.buffer.value.slice(index + 1);
      if (line !== "") this.onLine(line);
      index = this.buffer.value.indexOf("\n");
    }
  }

  private onLine(line: string): void {
    let message: JsonRpcResponse & { method?: string };
    try {
      message = JSON.parse(line) as JsonRpcResponse & { method?: string };
    } catch {
      return;
    }
    // A server-initiated request (sampling, roots) is answered with "not supported"
    // so it never hangs waiting on a client that does not implement it.
    if (typeof message.method === "string" && message.id !== undefined) {
      this.write({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: `harness does not implement ${message.method}` },
      });
      return;
    }
    const id = rpcId(message);
    if (id === undefined) return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (message.error) {
      pending.reject(rpcError(this.server.name, "request", message.error));
      return;
    }
    pending.resolve(message.result);
  }

  private failAll(reason: string): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new HarnessError(reason, "mcp_server_exited"));
      this.pending.delete(id);
    }
  }
}
