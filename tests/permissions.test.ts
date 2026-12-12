import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PermissionEngine,
  createDefaultPolicy,
  createDefaultRegistry,
  type AuditRecord,
  type ToolDefinition,
  type ToolRegistry,
} from "@harness/core";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

describe("permission policy", () => {
  let workspace: TestWorkspace;
  let registry: ToolRegistry;

  beforeEach(() => {
    workspace = createWorkspace();
    registry = createDefaultRegistry();
    mkdirSync(join(workspace.dir, "sub"), { recursive: true });
    writeFileSync(join(workspace.dir, "sub", "file.txt"), "hi");
  });

  afterEach(() => workspace.cleanup());

  const evaluate = async (mode: "ask" | "allow" | "deny", name: string, input: unknown) => {
    const tool = registry.get(name) as ToolDefinition<unknown>;
    return createDefaultPolicy({ mode }).evaluate({ tool, input, workspace: workspace.dir });
  };

  it("allows read-only tools and asks for writes and bash", async () => {
    expect((await evaluate("ask", "read", { path: "sub/file.txt" })).decision).toBe("allow");
    expect((await evaluate("ask", "list", { path: "." })).decision).toBe("allow");
    expect((await evaluate("ask", "write", { path: "x.txt", content: "x" })).decision).toBe("ask");
    expect((await evaluate("ask", "bash", { command: "echo hi" })).decision).toBe("ask");
  });

  it("deny mode blocks non-read tools even from the policy", async () => {
    expect((await evaluate("deny", "write", { path: "x.txt", content: "x" })).decision).toBe("deny");
    expect((await evaluate("deny", "read", { path: "sub/file.txt" })).decision).toBe("allow");
  });

  it("allow mode approves ask-level tools", async () => {
    expect((await evaluate("allow", "write", { path: "x.txt", content: "x" })).decision).toBe("allow");
  });

  it("denies credential reads and credential references in bash", async () => {
    writeFileSync(join(workspace.dir, ".env"), "SECRET=1");
    writeFileSync(join(workspace.dir, ".env.example"), "SECRET=");
    const env = await evaluate("ask", "read", { path: ".env" });
    expect(env.decision).toBe("deny");
    expect(env.ruleId).toBe("credential.read");

    expect((await evaluate("ask", "read", { path: ".env.example" })).decision).toBe("allow");
    expect((await evaluate("allow", "bash", { command: "cat .env" })).decision).toBe("deny");
  });

  it("denies git history rewrites and force push, but not force-with-lease", async () => {
    expect((await evaluate("allow", "bash", { command: "git reset --hard HEAD~1" })).decision).toBe("deny");
    expect((await evaluate("allow", "bash", { command: "git push --force origin main" })).decision).toBe("deny");
    expect((await evaluate("ask", "bash", { command: "git push --force-with-lease origin main" })).decision).toBe("ask");
  });

  it("denies path escapes and destructive bash regardless of mode", async () => {
    const escape = await evaluate("allow", "read", { path: "../secret.txt" });
    expect(escape.decision).toBe("deny");
    expect(escape.reason).toContain("escapes");

    const destructive = await evaluate("allow", "bash", { command: "rm -rf /" });
    expect(destructive.decision).toBe("deny");
    expect(destructive.reason).toContain("bash guard");

    const absolute = await evaluate("allow", "bash", { command: "cat C:\\Windows\\win.ini" });
    expect(absolute.decision).toBe("deny");
  });
});

describe("permission engine", () => {
  it("routes ask decisions through the approval handler and audits them", async () => {
    const workspace = createWorkspace();
    const registry = createDefaultRegistry();
    const tool = registry.get("write") as ToolDefinition<unknown>;
    const audits: AuditRecord[] = [];
    const engine = new PermissionEngine({
      policy: createDefaultPolicy({ mode: "ask" }),
      approval: async () => true,
      onAudit: (record) => audits.push(record),
    });

    const result = await engine.authorize({
      tool,
      input: { path: "x.txt", content: "x" },
      workspace: workspace.dir,
      callId: "c1",
    });
    expect(result.allowed).toBe(true);
    expect(result.decision).toBe("ask");
    expect(audits).toHaveLength(1);
    expect(audits[0]?.tool).toBe("write");
    expect(audits[0]?.ruleId).toBe("risk.medium");
    expect(audits[0]?.approver).toBe("user");
    workspace.cleanup();
  });

  it("denies when the approval handler rejects or no approver exists", async () => {
    const workspace = createWorkspace();
    const tool = createDefaultRegistry().get("bash") as ToolDefinition<unknown>;

    const rejecting = new PermissionEngine({
      policy: createDefaultPolicy({ mode: "ask" }),
      approval: async () => false,
    });
    const rejected = await rejecting.authorize({
      tool,
      input: { command: "echo hi" },
      workspace: workspace.dir,
      callId: "c2",
    });
    expect(rejected.allowed).toBe(false);
    expect(rejected.reason).toContain("rejected");

    const noApprover = new PermissionEngine({ policy: createDefaultPolicy({ mode: "ask" }) });
    const blocked = await noApprover.authorize({
      tool,
      input: { command: "echo hi" },
      workspace: workspace.dir,
      callId: "c3",
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toContain("no approver");
    workspace.cleanup();
  });

  it("never asks for denied verdicts", async () => {
    const workspace = createWorkspace();
    const tool = createDefaultRegistry().get("bash") as ToolDefinition<unknown>;
    const approval = vi.fn(async () => true);
    const engine = new PermissionEngine({ policy: createDefaultPolicy({ mode: "allow" }), approval });
    const result = await engine.authorize({
      tool,
      input: { command: "rm -rf /" },
      workspace: workspace.dir,
      callId: "c4",
    });
    expect(result.allowed).toBe(false);
    expect(approval).not.toHaveBeenCalled();
    workspace.cleanup();
  });
});
