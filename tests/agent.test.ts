import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  Agent,
  MockProvider,
  PermissionEngine,
  SessionStore,
  createDefaultPolicy,
  createDefaultRegistry,
  type AgentEvent,
  type ApprovalHandler,
  type HarnessConfig,
  type Provider,
  type Session,
  type ToolRegistry,
} from "@harness/core";
import { createWorkspace, testConfig, type TestWorkspace } from "./helpers.js";

interface Setup {
  workspace: TestWorkspace;
  config: HarnessConfig;
  session: Session;
  registry: ToolRegistry;
  events: AgentEvent[];
  build(provider: Provider, options?: { approval?: ApprovalHandler; maxSteps?: number }): Agent;
}

describe("agent loop", () => {
  let setup: Setup;

  beforeEach(() => {
    const workspace = createWorkspace();
    mkdirSync(join(workspace.dir, "src"), { recursive: true });
    writeFileSync(join(workspace.dir, "a.txt"), "alpha\nbeta\n");
    const config = testConfig(workspace.dir);
    const session = new SessionStore(config.sessionDir).create({
      workspace: config.workspace,
      provider: "mock",
      model: "mock-1",
    });
    const registry = createDefaultRegistry({ maxOutputChars: 10_000 });
    const events: AgentEvent[] = [];
    setup = {
      workspace,
      config,
      session,
      registry,
      events,
      build(provider, options = {}) {
        const permissions = new PermissionEngine({
          policy: createDefaultPolicy({ mode: config.approvalMode }),
          ...(options.approval ? { approval: options.approval } : {}),
        });
        const agentConfig = { ...config, ...(options.maxSteps ? { maxSteps: options.maxSteps } : {}) };
        return new Agent({
          config: agentConfig,
          provider,
          tools: registry,
          permissions,
          session,
          onEvent: (event) => events.push(event),
        });
      },
    };
  });

  afterEach(() => setup.workspace.cleanup());

  it("executes a tool call and feeds the result back to the provider", async () => {
    const provider = new MockProvider({
      turns: [
        {
          message: {
            role: "assistant",
            content: [{ type: "tool_call", id: "call-1", name: "read", input: { path: "a.txt" } }],
          },
        },
        { message: { role: "assistant", content: [{ type: "text", text: "the file starts with alpha" }] } },
      ],
    });

    const agent = setup.build(provider);
    const result = await agent.runTurn("what is in a.txt?");

    expect(result.reason).toBe("completed");
    expect(result.steps).toBe(2);
    expect(result.text).toBe("the file starts with alpha");
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1]?.messages.map((message) => message.role)).toEqual(["user", "assistant", "tool"]);
    expect(provider.requests[1]?.tools.map((tool) => tool.name)).toEqual([
      "read",
      "write",
      "edit",
      "list",
      "glob",
      "bash",
    ]);

    const asked = setup.session.events.find((event) => event.type === "permission_asked");
    expect(asked).toMatchObject({ type: "permission_asked", tool: "read", target: "a.txt", risk: "low" });
    const decided = setup.session.events.find((event) => event.type === "permission");
    expect(decided).toMatchObject({ type: "permission", ruleId: "mode.allow", approver: "policy", allowed: true });

    const toolResult = setup.session.events.find((event) => event.type === "tool_result");
    expect(toolResult).toMatchObject({ type: "tool_result", callId: "call-1", ok: true });
    expect(toolResult && "content" in toolResult ? toolResult.content : "").toContain("alpha");
    expect(setup.events.map((event) => event.type)).toContain("tool_end");

    const turnEnd = setup.session.events.at(-1);
    expect(turnEnd).toMatchObject({ type: "turn_end", reason: "completed" });
    const lines = readFileSync(setup.session.path, "utf8").trim().split("\n");
    expect(lines).toHaveLength(setup.session.events.length);
  });

  it("blocks a tool call when approval is rejected and tells the model", async () => {
    setup.config.approvalMode = "ask";
    const provider = new MockProvider({
      turns: [
        {
          message: {
            role: "assistant",
            content: [{ type: "tool_call", id: "call-2", name: "write", input: { path: "x.txt", content: "x" } }],
          },
        },
        { message: { role: "assistant", content: [{ type: "text", text: "write was blocked" }] } },
      ],
    });

    const result = await setup.build(provider, { approval: async () => false }).runTurn("write x");
    expect(result.reason).toBe("completed");
    expect(existsSync(join(setup.workspace.dir, "x.txt"))).toBe(false);

    const permission = setup.session.events.find((event) => event.type === "permission");
    expect(permission).toMatchObject({
      type: "permission",
      allowed: false,
      tool: "write",
      ruleId: "risk.medium",
      approver: "user",
      target: "x.txt",
    });
    const toolResult = setup.session.events.find((event) => event.type === "tool_result");
    expect(toolResult).toMatchObject({ type: "tool_result", ok: false });
    expect(toolResult && "content" in toolResult ? toolResult.content : "").toContain("permission denied");
  });

  it("reports unknown tools as tool errors without a permission request", async () => {
    const provider = new MockProvider({
      turns: [
        {
          message: {
            role: "assistant",
            content: [{ type: "tool_call", id: "call-3", name: "nope", input: {} }],
          },
        },
        { message: { role: "assistant", content: [{ type: "text", text: "tool missing" }] } },
      ],
    });
    const result = await setup.build(provider).runTurn("call nope");
    expect(result.reason).toBe("completed");
    expect(setup.session.events.some((event) => event.type === "permission")).toBe(false);
    const toolResult = setup.session.events.find((event) => event.type === "tool_result");
    expect(toolResult).toMatchObject({ type: "tool_result", ok: false });
    expect(toolResult && "content" in toolResult ? toolResult.content : "").toContain("unknown tool");
  });

  it("stops the turn when the same tool call keeps failing", async () => {
    const failing = () => ({
      message: {
        role: "assistant" as const,
        content: [{ type: "tool_call" as const, id: "same", name: "read", input: { path: "missing.txt" } }],
      },
    });
    const provider = new MockProvider({ turns: [failing(), failing(), failing(), failing(), failing()] });
    const result = await setup.build(provider, { maxSteps: 10 }).runTurn("read a file that is not there");

    expect(result.reason).toBe("error");
    expect(result.steps).toBe(3);
    const failure = setup.session.events.find((event) => event.type === "error");
    expect(failure).toMatchObject({ type: "error", code: "tool_failures" });
    expect(failure && "message" in failure ? failure.message : "").toContain("read failed 3 times");
  });

  it("keeps going while a working call breaks the failure streak", async () => {
    const bad = (id: string) => ({
      message: {
        role: "assistant" as const,
        content: [{ type: "tool_call" as const, id, name: "read", input: { path: "missing.txt" } }],
      },
    });
    const good = {
      message: {
        role: "assistant" as const,
        content: [{ type: "tool_call" as const, id: "ok", name: "read", input: { path: "a.txt" } }],
      },
    };
    const done = { message: {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "alpha" }],
    } };
    const provider = new MockProvider({
      turns: [bad("b1"), bad("b2"), good, bad("b3"), bad("b4"), done],
    });
    const result = await setup.build(provider, { maxSteps: 10 }).runTurn("recover from a missing file");

    expect(result.reason).toBe("completed");
    expect(result.text).toBe("alpha");
  });

  it("stops at maxSteps and records the reason", async () => {
    const provider = new MockProvider({
      turns: [
        {
          message: {
            role: "assistant",
            content: [{ type: "tool_call", id: "c1", name: "list", input: { path: "." } }],
          },
        },
        {
          message: {
            role: "assistant",
            content: [{ type: "tool_call", id: "c2", name: "list", input: { path: "." } }],
          },
        },
      ],
    });
    const result = await setup.build(provider, { maxSteps: 2 }).runTurn("loop");
    expect(result.reason).toBe("max_steps");
    expect(result.steps).toBe(2);
    expect(setup.session.events.at(-1)).toMatchObject({ type: "turn_end", reason: "max_steps" });
  });

  it("marks a turn as aborted when the signal fires", async () => {
    const provider: Provider = {
      id: "slow",
      model: "slow",
      complete(request) {
        return new Promise((_resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("provider timed out")), 5_000);
          request.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            },
            { once: true },
          );
        });
      },
    };

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const result = await setup.build(provider).runTurn("slow", { signal: controller.signal });
    expect(result.reason).toBe("aborted");
    expect(setup.session.events.at(-1)).toMatchObject({ type: "turn_end", reason: "aborted" });
  });

  it("restores a session and continues from the log", async () => {
    const first = new MockProvider({
      turns: [{ message: { role: "assistant", content: [{ type: "text", text: "one" }] } }],
    });
    await setup.build(first).runTurn("first");

    const resumed = new SessionStore(setup.config.sessionDir).resume(setup.session.id);
    const second = new MockProvider({
      turns: [{ message: { role: "assistant", content: [{ type: "text", text: "two" }] } }],
    });
    const permissions = new PermissionEngine({ policy: createDefaultPolicy({ mode: "allow" }) });
    const agent = new Agent({
      config: setup.config,
      provider: second,
      tools: setup.registry,
      permissions,
      session: resumed,
    });
    const result = await agent.runTurn("second");
    expect(result.text).toBe("two");
    expect(second.requests[0]?.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
    expect(resumed.messages()).toHaveLength(4);
  });
});
