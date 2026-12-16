import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CrewRuntime,
  MockProvider,
  PermissionEngine,
  ThreadRuntime,
  autoApprover,
  createSafetyPolicy,
  loadConfig,
  noApproverReason,
  readTool,
  writeTool,
  bashTool,
  type ToolContext,
} from "@harness/core";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

const workspaces: TestWorkspace[] = [];
function makeWorkspace(): TestWorkspace {
  const workspace = createWorkspace();
  workspaces.push(workspace);
  return workspace;
}

afterEach(() => {
  while (workspaces.length > 0) workspaces.pop()!.cleanup();
});

function engineFor(workspace: string, policy: "interactive" | "auto-read" | "auto", mode: "strict" | "standard" | "permissive" | "off" = "standard") {
  const approval = autoApprover(policy, mode);
  return new PermissionEngine({
    policy: createSafetyPolicy({ mode }),
    ...(approval ? { approval: approval as never } : {}),
    noApproverHint: undefined,
  });
}

function request(tool: typeof readTool | typeof writeTool | typeof bashTool, input: unknown, workspace: string) {
  return {
    tool: tool as never,
    input,
    workspace,
    callId: `call-${tool.name}`,
    sessionId: "approval-session",
  };
}

describe("approval policy", () => {
  it("fails an ask-level call in an interactive run and says how to fix it", async () => {
    const workspace = makeWorkspace();
    const engine = engineFor(workspace.dir, "interactive");
    const denied = await engine.authorize(request(writeTool as never, { path: "a.txt", content: "x" }, workspace.dir));
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toContain("no approver is available");
    expect(denied.reason).toContain("--approval auto-read");
    expect(denied.reason).toContain("--yes");
    // And the default reason string is the same one the engine reports.
    expect(noApproverReason()).toContain("--approval auto");

    // Precedence: CLI flag > HARNESS_APPROVAL > config file > interactive.
    mkdirSync(join(workspace.dir, ".harness"), { recursive: true });
    writeFileSync(join(workspace.dir, ".harness", "config.json"), JSON.stringify({ approvalPolicy: "auto-read" }));
    expect(loadConfig({ workspace: workspace.dir }, {}).approvalPolicy).toBe("auto-read");
    expect(loadConfig({ workspace: workspace.dir }, {}).approvalPolicySource).toBe("config");
    expect(loadConfig({ workspace: workspace.dir }, { HARNESS_APPROVAL: "auto" }).approvalPolicy).toBe("auto");
    expect(
      loadConfig({ workspace: workspace.dir, approvalPolicy: "interactive" }, { HARNESS_APPROVAL: "auto" }).approvalPolicy,
    ).toBe("interactive");
    expect(loadConfig({ workspace: makeWorkspace().dir }, {}).approvalPolicy).toBe("interactive");
  });

  it("auto-read approves read-only tools and nothing else", async () => {
    const workspace = makeWorkspace();
    writeFileSync(join(workspace.dir, "readme.md"), "hello\n");
    const engine = engineFor(workspace.dir, "auto-read");

    const read = await engine.authorize(request(readTool as never, { path: "readme.md" }, workspace.dir));
    expect(read.allowed).toBe(true);
    expect(read.approver).toBe("policy");

    const write = await engine.authorize(request(writeTool as never, { path: "a.txt", content: "x" }, workspace.dir));
    expect(write.allowed).toBe(false);

    // A read-only shell command is part of the read-only contract now; a mutating
    // one stays refused, which is what separates auto-read from auto.
    const listing = await engine.authorize(request(bashTool as never, { command: "ls -la" }, workspace.dir));
    expect(listing.allowed).toBe(true);

    const mutating = await engine.authorize(request(bashTool as never, { command: "echo hi > f" }, workspace.dir));
    expect(mutating.allowed).toBe(false);
  });

  it("auto approves writes but cannot unlock a deny rule", async () => {
    const workspace = makeWorkspace();
    mkdirSync(join(workspace.dir, ".harness"), { recursive: true });
    writeFileSync(join(workspace.dir, ".env"), "SECRET=1\n");
    const engine = engineFor(workspace.dir, "auto", "standard");

    const write = await engine.authorize(request(writeTool as never, { path: "a.txt", content: "x" }, workspace.dir));
    expect(write.allowed).toBe(true);

    // Credential reads and workspace escapes are deny verdicts: no approver runs for them.
    const secret = await engine.authorize(request(readTool as never, { path: ".env" }, workspace.dir));
    expect(secret.allowed).toBe(false);
    expect(secret.decision).toBe("deny");

    const escape = await engine.authorize(request(writeTool as never, { path: "../outside.txt", content: "x" }, workspace.dir));
    expect(escape.allowed).toBe(false);
    expect(escape.decision).toBe("deny");
  });

  it("records the policy in the thread log and lets children inherit it", async () => {
    const workspace = makeWorkspace();
    const runtime = new ThreadRuntime({ workspaceRoot: workspace.dir, approvalPolicy: "auto-read" });
    const parent = runtime.createThread({ title: "parent", runner: async () => ({ conclusion: "ok", artifacts: [] }) });
    await runtime.whenIdle();
    const header = runtime.getThread(parent.id).events[0];
    expect(header?.type).toBe("thread");
    if (header?.type !== "thread") return;
    expect(header.approvalPolicy).toBe("auto-read");

    const child = runtime.createThread({
      title: "child",
      parentId: parent.id,
      task: { goal: "inherit", completionCriteria: ["the child records the same policy"] },
      runner: async () => ({ conclusion: "ok", artifacts: [] }),
    });
    await runtime.whenIdle();
    const childHeader = runtime.getThread(child.id).events[0];
    expect(childHeader?.type === "thread" ? childHeader.approvalPolicy : undefined).toBe("auto-read");
  });

  it("lets an offline crew run a shell command under auto, and a read under auto-read", async () => {
    const workspace = makeWorkspace();
    const turns = (command: string) => [
      { message: { role: "assistant", content: [{ type: "tool_call", id: "c1", name: command === "read" ? "read" : "bash", input: command === "read" ? { path: "README.md" } : { command, timeout_ms: 10_000 } }] } },
      { message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
    ] as never;

    writeFileSync(join(workspace.dir, "README.md"), "crew-read-ok\n");
    const autoConfig = loadConfig({ workspace: workspace.dir, provider: "mock", approvalPolicy: "auto" }, {});
    const autoRuntime = new ThreadRuntime({ workspaceRoot: workspace.dir, approvalPolicy: "auto" });
    const autoCrew = new CrewRuntime({
      runtime: autoRuntime,
      config: autoConfig,
      provider: new MockProvider({ turns: turns("echo crew-auto-ok") }),
    });
    const autoRun = await autoCrew.spawn({
      task: { goal: "run one shell command", done_criteria: ["`echo crew-auto-ok` 输出包含 crew-auto-ok"] },
    });
    expect(autoRun.failed).toBe(false);

    const readConfig = loadConfig({ workspace: workspace.dir, provider: "mock", approvalPolicy: "auto-read" }, {});
    const readRuntime = new ThreadRuntime({ workspaceRoot: workspace.dir, approvalPolicy: "auto-read" });
    const readCrew = new CrewRuntime({
      runtime: readRuntime,
      config: readConfig,
      provider: new MockProvider({ turns: turns("read") }),
    });
    const readRun = await readCrew.spawn({
      task: { goal: "read one file", done_criteria: ["`README.md` 内容包含 crew-read-ok"] },
    });
    expect(readRun.failed).toBe(false);
  });

  it("runs a read-only shell command in a crew under standard + auto-read", async () => {
    const workspace = makeWorkspace();
    writeFileSync(join(workspace.dir, "README.md"), "crew-readme\n");
    const provider = new MockProvider({
      turns: [
        { message: { role: "assistant", content: [{ type: "tool_call", id: "c1", name: "bash", input: { command: "ls", timeout_ms: 10_000 } }] } },
        { message: { role: "assistant", content: [{ type: "text", text: "listed the workspace" }] } },
      ] as never,
    });
    const config = loadConfig({ workspace: workspace.dir, provider: "mock", approvalPolicy: "auto-read" }, {});
    const runtime = new ThreadRuntime({ workspaceRoot: workspace.dir, approvalPolicy: "auto-read" });
    const crew = new CrewRuntime({ runtime, config, provider });
    const run = await crew.spawn({
      task: { goal: "list the workspace", done_criteria: ["`ls` 输出包含 README.md"] },
    });
    expect(run.failed).toBe(false);
    expect(run.report.conclusion).toContain("listed the workspace");

    // `ls` went through: the audit shows an allowed bash call, so the classifier
    // really approved it rather than the tool never being called.
    const audit = readFileSync(join(workspace.dir, ".harness", "audit", "permissions.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { tool: string; allowed: boolean });
    expect(audit.some((record) => record.tool === "bash" && record.allowed)).toBe(true);
  });

  it("keeps high-risk tools behind the safety mode even under auto", async () => {
    const workspace = makeWorkspace();
    const ctx: ToolContext = {
      workspace: workspace.dir,
      sessionId: "approval-high",
      overflowDir: join(workspace.dir, ".harness", "overflow", "approval-high"),
    };
    const standard = engineFor(workspace.dir, "auto", "standard");
    const highInStandard = await standard.authorize(request(bashTool as never, { command: "echo hi" }, workspace.dir));
    expect(highInStandard.allowed).toBe(false);
    expect(highInStandard.reason).toContain("requires approval");

    const permissive = engineFor(workspace.dir, "auto", "permissive");
    const highInPermissive = await permissive.authorize(request(bashTool as never, { command: "echo hi" }, workspace.dir));
    expect(highInPermissive.allowed).toBe(true);

    // The tool really runs once allowed, so this is not a paperwork-only pass.
    const result = await bashTool.execute({ command: "echo approval-ok", timeout_ms: 10_000 }, ctx);
    expect(result.content).toContain("approval-ok");
  });
});
