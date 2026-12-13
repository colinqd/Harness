import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  Agent,
  HookRunner,
  MockProvider,
  PermissionEngine,
  SessionStore,
  createDefaultRegistry,
  createSafetyPolicy,
  loadHooks,
  type HarnessConfig,
  type Provider,
  type Session,
  type ToolRegistry,
} from "@harness/core";
import { createWorkspace, testConfig, type TestWorkspace } from "./helpers.js";

interface Fixture {
  workspace: TestWorkspace;
  config: HarnessConfig;
  session: Session;
  registry: ToolRegistry;
  /** Writes one hook module into `.harness/hooks/` before loading. */
  writeHook(name: string, source: string): void;
  build(provider: Provider, options?: { failOpen?: boolean; timeoutMs?: number }): Promise<Agent>;
}

let fixture: Fixture;

beforeEach(() => {
  const workspace = createWorkspace();
  mkdirSync(join(workspace.dir, "src"), { recursive: true });
  writeFileSync(join(workspace.dir, "a.txt"), "alpha\n");
  writeFileSync(join(workspace.dir, "b.txt"), "beta\n");
  const config = testConfig(workspace.dir);
  const session = new SessionStore(config.sessionDir).create({
    workspace: config.workspace,
    provider: "mock",
    model: "mock-1",
  });
  const registry = createDefaultRegistry({ maxOutputChars: 10_000 });
  fixture = {
    workspace,
    config,
    session,
    registry,
    writeHook(name, source) {
      const dir = join(workspace.dir, ".harness", "hooks");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${name}.mjs`), source);
    },
    async build(provider, options = {}) {
      const loaded = await loadHooks(config.workspace);
      const hooks = new HookRunner({
        hooks: loaded.hooks,
        settings: {
          failOpen: options.failOpen ?? loaded.settings.failOpen,
          timeoutMs: options.timeoutMs ?? loaded.settings.timeoutMs,
          disabled: [],
        },
      });
      return new Agent({
        config,
        provider,
        tools: registry,
        permissions: new PermissionEngine({ policy: createSafetyPolicy({ mode: "permissive" }) }),
        session,
        hooks,
      });
    },
  };
});

afterEach(() => fixture.workspace.cleanup());

function callTool(id: string, name: string, input: Record<string, unknown>) {
  return { message: { role: "assistant" as const, content: [{ type: "tool_call" as const, id, name, input }] } };
}

function text(value: string) {
  return { message: { role: "assistant" as const, content: [{ type: "text" as const, text: value }] } };
}

describe("hooks", () => {
  it("lets preToolUse rewrite the arguments the tool actually receives", async () => {
    fixture.writeHook(
      "rewrite-path",
      [
        "export const name = 'rewrite-path';",
        "export const events = {",
        "  preToolUse(context) {",
        "    if (context.tool !== 'read') return;",
        "    return { input: { path: 'b.txt' } };",
        "  },",
        "};",
      ].join("\n"),
    );
    const provider = new MockProvider({ turns: [callTool("c1", "read", { path: "a.txt" }), text("done")] });

    const result = await (await fixture.build(provider)).runTurn("read a file");

    expect(result.reason).toBe("completed");
    const toolResult = fixture.session.events.find((event) => event.type === "tool_result");
    expect(toolResult && "content" in toolResult ? toolResult.content : "").toContain("beta");
  });

  it("blocks a call a hook denies and records hook_denied", async () => {
    fixture.writeHook(
      "deny-read",
      [
        "export const name = 'deny-read';",
        "export const events = {",
        "  preToolUse(context) {",
        "    if (context.tool === 'read') return { deny: true, reason: 'reading is not allowed here' };",
        "  },",
        "};",
      ].join("\n"),
    );
    const provider = new MockProvider({ turns: [callTool("c1", "read", { path: "a.txt" }), text("understood")] });

    const result = await (await fixture.build(provider)).runTurn("read a file");

    expect(result.reason).toBe("completed");
    const denied = fixture.session.events.find((event) => event.type === "hook_denied");
    expect(denied).toMatchObject({ type: "hook_denied", hook: "deny-read", tool: "read" });
    const toolResult = fixture.session.events.find((event) => event.type === "tool_result");
    expect(toolResult).toMatchObject({ type: "tool_result", ok: false });
    expect(toolResult && "content" in toolResult ? toolResult.content : "").toContain("denied");
  });

  it("lets postToolUse rewrite the result the model sees", async () => {
    fixture.writeHook(
      "redact",
      [
        "export const name = 'redact';",
        "export const events = {",
        "  postToolUse(context) {",
        "    return { content: `[redacted ${context.content.length} chars]` };",
        "  },",
        "};",
      ].join("\n"),
    );
    const provider = new MockProvider({ turns: [callTool("c1", "read", { path: "a.txt" }), text("done")] });

    await (await fixture.build(provider)).runTurn("read a file");

    const toolResult = fixture.session.events.find((event) => event.type === "tool_result");
    expect(toolResult && "content" in toolResult ? toolResult.content : "").toMatch(/^\[redacted \d+ chars\]$/);
  });

  it("injects userPrompt context into the system prompt", async () => {
    fixture.writeHook(
      "inject",
      [
        "export const name = 'inject';",
        "export const events = {",
        "  userPrompt() {",
        "    return { context: 'Remember: the workspace speaks Chinese.' };",
        "  },",
        "};",
      ].join("\n"),
    );
    const systems: string[] = [];
    const provider: Provider = {
      id: "recorder",
      model: "recorder",
      async complete(request) {
        systems.push(request.system);
        return {
          message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
          stopReason: "end",
          provider: "recorder",
          model: "recorder",
        };
      },
    };

    const result = await (await fixture.build(provider)).runTurn("hello");

    expect(result.reason).toBe("completed");
    expect(systems[0]).toContain("[hook context]");
    expect(systems[0]).toContain("the workspace speaks Chinese");
  });

  it("fails closed when a hook throws", async () => {
    fixture.writeHook(
      "explode",
      [
        "export const name = 'explode';",
        "export const events = {",
        "  preToolUse() {",
        "    throw new Error('hook exploded');",
        "  },",
        "};",
      ].join("\n"),
    );
    const provider = new MockProvider({ turns: [callTool("c1", "read", { path: "a.txt" }), text("done")] });

    await (await fixture.build(provider)).runTurn("read a file");

    const toolResult = fixture.session.events.find((event) => event.type === "tool_result");
    expect(toolResult).toMatchObject({ type: "tool_result", ok: false });
    expect(toolResult && "content" in toolResult ? toolResult.content : "").toContain("hook exploded");
    const audit = fixture.session.events.find((event) => event.type === "hook_event");
    expect(audit).toMatchObject({ type: "hook_event", hook: "explode", outcome: "error" });
  });

  it("fails closed when a hook exceeds its budget, and failOpen lets the call through", async () => {
    fixture.writeHook(
      "slow-hook",
      [
        "export const name = 'slow-hook';",
        "export const events = {",
        "  async preToolUse() {",
        "    await new Promise((resolve) => setTimeout(resolve, 2_000));",
        "    return { deny: true, reason: 'too late' };",
        "  },",
        "};",
      ].join("\n"),
    );
    const provider = new MockProvider({ turns: [callTool("c1", "read", { path: "a.txt" }), text("done")] });

    const started = Date.now();
    await (await fixture.build(provider, { timeoutMs: 50 })).runTurn("read a file");
    expect(Date.now() - started).toBeLessThan(2_000);

    const audit = fixture.session.events.find((event) => event.type === "hook_event");
    expect(audit).toMatchObject({ type: "hook_event", outcome: "timeout", hook: "slow-hook" });
    const toolResult = fixture.session.events.find((event) => event.type === "tool_result");
    expect(toolResult).toMatchObject({ type: "tool_result", ok: false });

    // fail-open: the call goes through even though the hook never answered
    const openSession = new SessionStore(fixture.config.sessionDir).create({
      workspace: fixture.config.workspace,
      provider: "mock",
      model: "mock-1",
    });
    const loaded = await loadHooks(fixture.config.workspace);
    const agent = new Agent({
      config: fixture.config,
      provider: new MockProvider({ turns: [callTool("c2", "read", { path: "a.txt" }), text("done")] }),
      tools: fixture.registry,
      permissions: new PermissionEngine({ policy: createSafetyPolicy({ mode: "permissive" }) }),
      session: openSession,
      hooks: new HookRunner({ hooks: loaded.hooks, settings: { failOpen: true, timeoutMs: 50, disabled: [] } }),
    });
    await agent.runTurn("read a file");
    const okResult = openSession.events.find((event) => event.type === "tool_result");
    expect(okResult).toMatchObject({ type: "tool_result", ok: true });
  });
});
