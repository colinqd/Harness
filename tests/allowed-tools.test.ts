import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CrewRuntime,
  MockProvider,
  PermissionEngine,
  SessionStore,
  ThreadRuntime,
  autoApprover,
  checkAllowedTools,
  createSafetyPolicy,
  isExternalToolName,
  loadConfig,
  matchAllowedTool,
  writeTool,
  type ApprovalPolicy,
  type SafetyMode,
} from "@harness/core";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

const workspaces: TestWorkspace[] = [];
afterEach(() => {
  while (workspaces.length > 0) workspaces.pop()!.cleanup();
});

function workspace(): TestWorkspace {
  const made = createWorkspace();
  workspaces.push(made);
  return made;
}

const spawnTurn = {
  message: {
    role: "assistant",
    content: [
      {
        type: "tool_call",
        id: "s1",
        name: "spawn_subagent",
        input: {
          task: "say hello from the child",
          done_criteria: ["the child returns one sentence"],
          scope_out: [],
          max_steps: 4,
        },
      },
    ],
  },
};
const textTurn = (text: string) => ({ message: { role: "assistant", content: [{ type: "text", text }] } });

async function runCrew(allowedTools: string[], policy: ApprovalPolicy = "auto-read") {
  const made = workspace();
  const config = loadConfig(
    { workspace: made.dir, provider: "mock", approvalPolicy: policy, safety: { mode: "standard" }, allowedTools },
    {},
  );
  const runtime = new ThreadRuntime({ workspaceRoot: made.dir, approvalPolicy: policy });
  const provider = new MockProvider({
    turns: [spawnTurn, textTurn("child finished the task"), textTurn("delegated and got the Report")] as never,
  });
  const crew = new CrewRuntime({ runtime, config, provider });
  const run = await crew.spawn({ task: { goal: "delegate one task", done_criteria: ["`spawn_subagent` 返回 Report"] } });
  // Every session that ran belongs to this crew (parent + child): merge them so the
  // assertions do not depend on which file the store lists first.
  const sessions = new SessionStore(config.sessionDir);
  const events = sessions.list().flatMap((info) => sessions.resume(info.id).events);
  return { run, events, made };
}

describe("allowedTools", () => {
  it("lets an unattended crew spawn a subagent and receive its Report", async () => {
    const { run, events } = await runCrew(["spawn_subagent"]);
    expect(run.failed).toBe(false);

    const spawned = events.find((event) => event.type === "subagent_spawned");
    expect(spawned).toBeDefined();
    const reported = events.find((event) => event.type === "subagent_report");
    expect(reported).toBeDefined();
    if (reported?.type !== "subagent_report") return;
    expect(reported.report.conclusion).toContain("child finished the task");

  });

  it("refuses to delegate without the grant, and names the config that would allow it", async () => {
    const { run, events } = await runCrew([]);
    expect(events.some((event) => event.type === "subagent_spawned")).toBe(false);
    const refusal = events.find((event) => event.type === "tool_result" && !event.ok);
    expect(refusal).toBeDefined();
    if (refusal?.type !== "tool_result") return;
    expect(refusal.content).toContain("allowedTools");
    expect(refusal.content).toContain("spawn_subagent");
    expect(run.failed).toBe(false);
  });

  it("never overrides a deny rule", async () => {
    const made = workspace();
    const approval = autoApprover("auto-read", "standard", [], ["write"]);
    const engine = new PermissionEngine({ policy: createSafetyPolicy({ mode: "standard" }), ...(approval ? { approval } : {}) });
    const result = await engine.authorize({
      tool: writeTool as never,
      input: { path: "../outside.txt", content: "x" },
      workspace: made.dir,
      callId: "deny-write",
      sessionId: "deny-session",
    });
    expect(result.decision).toBe("deny");
    expect(result.allowed).toBe(false);
    expect(result.allowedBy).toBeUndefined();
  });

  it("stays out of the way when a person is present", async () => {
    const made = workspace();
    mkdirSync(join(made.dir, ".harness"), { recursive: true });
    const approval = autoApprover("interactive", "standard", [], ["write"]);
    expect(approval).toBeUndefined();
    const engine = new PermissionEngine({ policy: createSafetyPolicy({ mode: "standard" }) });
    const result = await engine.authorize({
      tool: writeTool as never,
      input: { path: "a.txt", content: "x" },
      workspace: made.dir,
      callId: "interactive-write",
      sessionId: "interactive-session",
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain("no approver is available");
    // ...and no allowance sneaks in through the grant list.
    const granted = new PermissionEngine({
      policy: createSafetyPolicy({ mode: "standard" }),
      approval: autoApprover("auto-read", "standard", [], ["write"])!,
    });
    const allowed = await granted.authorize({
      tool: writeTool as never,
      input: { path: "a.txt", content: "x" },
      workspace: made.dir,
      callId: "granted-write",
      sessionId: "granted-session",
    });
    expect(allowed.allowedBy).toBe("allowedTools[0]");
  });

  it("accepts full MCP and plugin tool names, and only exact matches", () => {
    expect(matchAllowedTool("mcp__github__search", ["mcp__github__search"])?.index).toBe(0);
    expect(matchAllowedTool("plugin__demo__word_count", ["plugin__demo__word_count"])?.index).toBe(0);
    expect(matchAllowedTool("spawn_subagent", ["spawn_*"])).toBeUndefined();
    expect(matchAllowedTool("spawn_subagent", ["spawn"])).toBeUndefined();
    expect(matchAllowedTool("spawn_subagent", ["spawn_subagent", "spawn_subagent"])?.index).toBe(0);
    expect(isExternalToolName("mcp__github__search")).toBe(true);
    expect(isExternalToolName("spawn_subagent")).toBe(false);
  });

  it("warns about unknown names without failing the run", () => {
    const unknown = checkAllowedTools(["spawn_subagent", "no_such_tool"], ["spawn_subagent", "read", "bash"]);
    expect(unknown).toEqual(["no_such_tool"]);
    expect(checkAllowedTools(["mcp__github__search"], ["read"])).toEqual(["mcp__github__search"]);

    const made = workspace();
    mkdirSync(join(made.dir, ".harness"), { recursive: true });
    writeFileSync(
      join(made.dir, ".harness", "config.json"),
      JSON.stringify({ allowedTools: ["spawn_subagent", "no_such_tool"] }),
    );
    const config = loadConfig({ workspace: made.dir }, {});
    expect(config.allowedTools).toEqual(["spawn_subagent", "no_such_tool"]);
  });
});
