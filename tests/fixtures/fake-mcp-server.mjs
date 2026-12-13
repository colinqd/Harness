#!/usr/bin/env node
/**
 * A tiny MCP server for tests: newline-delimited JSON-RPC 2.0 over stdin/stdout.
 * Tools: echo (returns its argument), boom (isError), slow (answers late),
 * crash (kills the process without answering).
 */
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf("\n");
  while (index >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line !== "") handle(JSON.parse(line));
    index = buffer.indexOf("\n");
  }
});

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function handle(message) {
  const { id, method, params } = message;
  if (method === "initialize") {
    send({ jsonrpc: "2.0", id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1.0.0" } } });
    return;
  }
  if (method === "notifications/initialized") return;
  if (method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        tools: [
          { name: "echo", description: "echo the text back", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
          { name: "boom", description: "always fails", inputSchema: { type: "object", properties: {} } },
          { name: "slow", description: "answers after a delay", inputSchema: { type: "object", properties: { delayMs: { type: "number" } } } },
          { name: "crash", description: "kills the server", inputSchema: { type: "object", properties: {} } },
        ],
      },
    });
    return;
  }
  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments ?? {};
    if (name === "echo") {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `echo: ${String(args.text ?? "")}` }] } });
      return;
    }
    if (name === "boom") {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "kaboom" }], isError: true } });
      return;
    }
    if (name === "slow") {
      const delay = Number(args.delayMs ?? 5_000);
      setTimeout(() => {
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "late reply" }] } });
      }, delay);
      return;
    }
    if (name === "crash") {
      process.exit(1);
    }
    send({ jsonrpc: "2.0", id, error: { code: -32602, message: `unknown tool ${String(name)}` } });
    return;
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `unknown method ${String(method)}` } });
}
