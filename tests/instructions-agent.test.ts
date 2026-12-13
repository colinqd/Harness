import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Agent,
  MockProvider,
  PermissionEngine,
  SessionStore,
  createDefaultRegistry,
  createSafetyPolicy,
} from "@harness/core";
import { runInstructionsCommand } from "@harness/cli/instructions";
import { createWorkspace, testConfig, type TestWorkspace } from "./helpers.js";

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function textTurn(text: string) {
  return { message: { role: "assistant" as const, content: [{ type: "text" as const, text }] } };
}

describe("instruction injection", () => {
  let workspace: TestWorkspace;
  let config: ReturnType<typeof testConfig>;

  beforeEach(() => {
    workspace = createWorkspace();
    config = testConfig(workspace.dir);
  });

  afterEach(() => workspace.cleanup());

  const makeAgent = (provider: MockProvider, instructions?: Record<string, unknown>) => {
    const store = new SessionStore(config.sessionDir);
    const session = store.create({ workspace: config.workspace, provider: "mock", model: "mock-1" });
    const agent = new Agent({
      config,
      provider,
      tools: createDefaultRegistry(),
      permissions: new PermissionEngine({ policy: createSafetyPolicy({ mode: config.safety.mode }) }),
      session,
      ...(instructions ? { instructions } : {}),
    });
    return { agent, session };
  };

  it("injects instructions on every turn and logs metadata only", async () => {
    write(join(workspace.dir, "AGENTS.md"), "PROJECT RULE MARKER: run pnpm test before commit");
    const provider = new MockProvider({ turns: [textTurn("one"), textTurn("two")] });
    const { agent, session } = makeAgent(provider, {});

    await agent.runTurn("first");
    await agent.runTurn("second");

    expect(provider.requests).toHaveLength(2);
    for (const request of provider.requests) {
      expect(request.system).toContain("PROJECT RULE MARKER");
      expect(request.system).toContain("project AGENTS.md");
    }

    const events = session.events.filter((event) => event.type === "instruction_loaded");
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event).toMatchObject({ type: "instruction_loaded", truncated: false, skipped: [] });
      if (event.type === "instruction_loaded") {
        expect(event.sources).toContain("project AGENTS.md");
        expect(event.tokens).toBeGreaterThan(0);
        expect(event.budgetTokens).toBe(2000);
      }
      expect(JSON.stringify(event)).not.toContain("PROJECT RULE MARKER");
      expect(JSON.stringify(event)).not.toContain("run pnpm test before commit");
    }
  });

  it("records skipped sources when the budget truncates", async () => {
    write(join(workspace.dir, "AGENTS.md"), "project rule line about conventions\n".repeat(80));
    const provider = new MockProvider({ turns: [textTurn("done")] });
    const { agent, session } = makeAgent(provider, { budgetTokens: 20 });

    await agent.runTurn("go");

    const event = session.events.find((item) => item.type === "instruction_loaded");
    expect(event).toMatchObject({ type: "instruction_loaded", truncated: true });
    if (event?.type === "instruction_loaded") {
      expect(event.skipped.some((label) => label.includes("project AGENTS.md"))).toBe(true);
      expect(event.sources).not.toContain("project AGENTS.md");
      expect(event.tokens).toBeLessThanOrEqual(20);
    }
    expect(provider.requests[0]?.system).toContain("truncated");
    expect(provider.requests[0]?.system).toContain("not loaded");
  });

  it("prints every layer source from the instructions command", async () => {
    write(join(workspace.dir, "AGENTS.md"), "project rule body");
    write(join(workspace.dir, "src", "AGENTS.md"), "src rule body");
    write(join(workspace.dir, "src", "api", "AGENTS.md"), "api dir rule body");
    write(
      join(workspace.dir, ".harness", "rules", "api.md"),
      ["---", 'paths: ["src/api/**"]', "---", "api rule body"].join("\n"),
    );

    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const code = await runInstructionsCommand(["--cwd", workspace.dir, "src/api/users.ts"]);
      expect(code).toBe(0);
      const output = spy.mock.calls.map((call) => String(call[0])).join("");
      expect(output).toContain("project AGENTS.md");
      expect(output).toContain("src/AGENTS.md");
      expect(output).toContain("src/api/AGENTS.md");
      expect(output).toContain(".harness/rules/api.md");
      expect(output).toContain("built-in default");
      expect(output).toContain("budget");
    } finally {
      spy.mockRestore();
    }
  });
});
