import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  Agent,
  MCP_TOOL_PREFIX,
  MockProvider,
  SessionStore,
  McpClient,
  PermissionEngine,
  ToolRegistry,
  createSafetyPolicy,
  loadMcpTools,
  mcpToolName,
  parseMcpToolName,
  type LoadedMcp,
  type McpServerConfig,
} from "@harness/core";
import { createWorkspace, testConfig, type TestWorkspace } from "./helpers.js";

const FAKE_SERVER = join(process.cwd(), "tests", "fixtures", "fake-mcp-server.mjs");

function stdioServer(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    name: "fake",
    transport: "stdio",
    command: process.execPath,
    args: [FAKE_SERVER],
    enabled: true,
    ...overrides,
  };
}

const loaded: LoadedMcp[] = [];

afterEach(async () => {
  while (loaded.length > 0) await loaded.pop()!.close();
});

describe("mcp client", () => {
  it("runs initialize, tools/list and tools/call over stdio", async () => {
    const workspace: TestWorkspace = createWorkspace();
    try {
      const mcp = await loadMcpTools(workspace.dir, { config: { servers: [stdioServer()] } });
      loaded.push(mcp);

      expect(mcp.servers).toHaveLength(1);
      expect(mcp.servers[0]).toMatchObject({ name: "fake", transport: "stdio", status: "ok" });
      expect(mcp.servers[0]!.tools.map((tool) => tool.name)).toEqual(["echo", "boom", "slow", "crash"]);
      expect(mcp.servers[0]!.prefix).toBe("mcp__fake__");

      const echo = mcp.tools.find((tool) => tool.name === mcpToolName("fake", "echo"))!;
      expect(echo.name).toBe("mcp__fake__echo");
      expect(echo.description).toContain("[mcp:fake]");
      expect(echo.risk).toBe("high");

      const result = await echo.execute({ text: "hi" }, {} as never);
      expect(result.isError).toBe(false);
      expect(result.content).toBe("echo: hi");

      const boom = mcp.tools.find((tool) => tool.name === "mcp__fake__boom")!;
      const failed = await boom.execute({}, {} as never);
      expect(failed.isError).toBe(true);
      expect(failed.content).toBe("kaboom");
    } finally {
      workspace.cleanup();
    }
  });

  it("asks before calling an external tool, and an allow rule by prefix overrides that", async () => {
    const workspace = createWorkspace();
    try {
      const mcp = await loadMcpTools(workspace.dir, { config: { servers: [stdioServer()] } });
      loaded.push(mcp);
      const registry = new ToolRegistry();
      for (const tool of mcp.tools) registry.register(tool);
      const tool = registry.get("mcp__fake__echo")!;
      expect(tool).toBeDefined();

      const asking = new PermissionEngine({ policy: createSafetyPolicy({ mode: "standard" }) });
      const verdict = await asking.authorize({ tool, input: {}, workspace: workspace.dir, callId: "c1" });
      expect(verdict.decision).toBe("ask");

      const allowing = new PermissionEngine({
        policy: createSafetyPolicy({ mode: "standard", rules: { allow: ["mcp__fake__*"], deny: [] } }),
      });
      const allowed = await allowing.authorize({ tool, input: {}, workspace: workspace.dir, callId: "c2" });
      expect(allowed).toMatchObject({ decision: "allow", ruleId: "rules.allow" });

      const denying = new PermissionEngine({
        policy: createSafetyPolicy({ mode: "standard", rules: { allow: [], deny: ["mcp__fake__*"] } }),
      });
      const denied = await denying.authorize({ tool, input: {}, workspace: workspace.dir, callId: "c3" });
      expect(denied).toMatchObject({ decision: "deny", ruleId: "rules.deny" });
    } finally {
      workspace.cleanup();
    }
  });

  it("isolates a server that dies at startup", async () => {
    const workspace = createWorkspace();
    try {
      const mcp = await loadMcpTools(workspace.dir, {
        config: {
          servers: [
            stdioServer({ name: "broken", command: process.execPath, args: ["-e", "process.exit(3)"] }),
            stdioServer(),
          ],
        },
      });
      loaded.push(mcp);

      const broken = mcp.servers.find((server) => server.name === "broken")!;
      expect(broken.status).toBe("failed");
      expect(broken.error ?? "").toContain("broken");
      expect(broken.tools).toEqual([]);

      const fake = mcp.servers.find((server) => server.name === "fake")!;
      expect(fake.status).toBe("ok");
      const builtinLookalike = mcp.tools.find((tool) => tool.name === "mcp__fake__echo")!;
      expect(await builtinLookalike.execute({ text: "still here" }, {} as never)).toMatchObject({
        isError: false,
        content: "echo: still here",
      });
    } finally {
      workspace.cleanup();
    }
  });

  it("returns a structured timeout error instead of hanging", async () => {
    const workspace = createWorkspace();
    try {
      const mcp = await loadMcpTools(workspace.dir, {
        config: { servers: [stdioServer({ name: "slowpoke", timeoutMs: 1_000 })] },
      });
      loaded.push(mcp);
      const slow = mcp.tools.find((tool) => tool.name === "mcp__slowpoke__slow");
      expect(slow, "the slowpoke server did not start").toBeDefined();

      const started = Date.now();
      // The fixture answers after 60s: returning at all proves the call did not wait
      // for it, and the error code proves it came from the timeout path. The elapsed
      // bound is loose on purpose — a full parallel suite can delay a 1s timer.
      const result = await slow!.execute({ delayMs: 60_000 }, {} as never);
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(result.isError).toBe(true);
      expect(result.content).toContain("did not answer");
      expect(result.metadata).toMatchObject({ mcpErrorCode: "mcp_timeout" });
    } finally {
      workspace.cleanup();
    }
  });

  it("speaks streamable HTTP and reuses the session id", async () => {
    const calls: Array<{ headers: Record<string, string>; body: unknown }> = [];
    let session = 0;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      calls.push({ headers: (init?.headers ?? {}) as Record<string, string>, body });
      if (body.method === "initialize") {
        session += 1;
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2024-11-05", serverInfo: { name: "remote" } } }),
          { status: 200, headers: { "content-type": "application/json", "mcp-session-id": `sess-${session}` } },
        );
      }
      if (body.method === "tools/list") {
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "ping", description: "pong", inputSchema: { type: "object" } }] } }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      if (body.method === "tools/call") {
        return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "pong" }] } })}\n\n`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response("", { status: 202 });
    }) as typeof fetch;

    const client = new McpClient(
      { name: "remote", transport: "http", url: "https://mcp.example/rpc", enabled: true },
      { fetchImpl },
    );
    const { tools } = await client.connect();
    expect(tools.map((tool) => tool.name)).toEqual(["ping"]);
    expect(String(inputOf(calls[0]!.headers, "mcp-session-id") ?? "")).toBe("");
    expect(String(inputOf(calls[1]!.headers, "mcp-session-id") ?? "")).toBe("sess-1");

    const result = await client.callTool("ping", {});
    expect(result.content).toBe("pong");
    await client.close();
  });

  it("names and parses the mcp__<server>__<tool> namespace", () => {
    expect(mcpToolName("github", "create_issue")).toBe("mcp__github__create_issue");
    expect(mcpToolName("my server", "a.b")).toBe("mcp__my_server__a_b");
    expect(MCP_TOOL_PREFIX).toBe("mcp__");
    expect(parseMcpToolName("mcp__github__create_issue")).toEqual({ server: "github", tool: "create_issue" });
    expect(parseMcpToolName("read")).toBeUndefined();
  });
it("lets the agent call a namespaced mcp tool through the normal loop", async () => {
    const workspace = createWorkspace();
    try {
      const mcp = await loadMcpTools(workspace.dir, { config: { servers: [stdioServer()] } });
      loaded.push(mcp);

      const session = new SessionStore(join(workspace.dir, ".harness", "sessions")).create({
        workspace: workspace.dir,
        provider: "mock",
        model: "mock-1",
      });
      const provider = new MockProvider({
        turns: [
          {
            message: {
              role: "assistant",
              content: [{ type: "tool_call", id: "m1", name: "mcp__fake__echo", input: { text: "hello" } }],
            },
          },
          { message: { role: "assistant", content: [{ type: "text", text: "the server said hello" }] } },
        ],
      });
      const agent = new Agent({
        config: testConfig(workspace.dir),
        provider,
        tools: (() => {
          const registry = new ToolRegistry();
          for (const tool of mcp.tools) registry.register(tool);
          return registry;
        })(),
        permissions: new PermissionEngine({
          policy: createSafetyPolicy({ mode: "standard", rules: { allow: ["mcp__fake__*"], deny: [] } }),
        }),
        session,
      });

      const result = await agent.runTurn("use the echo tool");
      expect(result.reason).toBe("completed");
      const toolResult = session.events.find((event) => event.type === "tool_result");
      expect(toolResult).toMatchObject({ type: "tool_result", name: "mcp__fake__echo", ok: true });
      expect(toolResult && "content" in toolResult ? toolResult.content : "").toBe("echo: hello");
    } finally {
      workspace.cleanup();
    }
  });
});

function inputOf(headers: Record<string, string>, key: string): string | undefined {
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === key) return value;
  }
  return undefined;
}
