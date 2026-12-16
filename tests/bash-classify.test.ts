import { afterEach, describe, expect, it } from "vitest";
import {
  PermissionEngine,
  autoApprover,
  bashTool,
  classifyBashCommand,
  createSafetyPolicy,
  type ApprovalPolicy,
  type SafetyMode,
} from "@harness/core";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

const workspaces: TestWorkspace[] = [];
afterEach(() => {
  while (workspaces.length > 0) workspaces.pop()!.cleanup();
});

/** Bash is `ask` under standard, so the approver is the only thing deciding here. */
async function approve(command: string, policy: ApprovalPolicy = "auto-read", mode: SafetyMode = "standard") {
  const workspace = createWorkspace();
  workspaces.push(workspace);
  const approval = autoApprover(policy, mode);
  const engine = new PermissionEngine({
    policy: createSafetyPolicy({ mode }),
    ...(approval ? { approval } : {}),
  });
  const result = await engine.authorize({
    tool: bashTool as never,
    input: { command },
    workspace: workspace.dir,
    callId: "call-bash",
    sessionId: "classify-session",
  });
  return { allowed: result.allowed, kind: classifyBashCommand(command).kind, reason: classifyBashCommand(command).reason };
}

describe("read-only command classification", () => {
  it("approves plain listings and git reads", async () => {
    for (const command of ["ls -la", "git status", "git diff --stat", "cat README.md", "node --version", "npm ls"]) {
      const result = await approve(command);
      expect(result.kind, command).toBe("read-only");
      expect(result.allowed, command).toBe(true);
    }
  });

  it("refuses a redirection that writes a file", async () => {
    const result = await approve("echo hi > f");
    expect(result.kind).toBe("mutating");
    expect(result.allowed).toBe(false);
  });

  it("refuses a recursive delete", async () => {
    const result = await approve("rm -rf x");
    expect(result.kind).toBe("mutating");
    expect(result.allowed).toBe(false);
  });

  it("approves a pipe when both sides only read", async () => {
    const result = await approve("cat a | grep b");
    expect(result.kind).toBe("read-only");
    expect(result.allowed).toBe(true);
  });

  it("refuses a pipe into a writer", async () => {
    const result = await approve("cat a | tee b");
    expect(result.kind).toBe("mutating");
    expect(result.allowed).toBe(false);
  });

  it("refuses command substitution instead of guessing what it returns", async () => {
    const result = await approve("echo $(whoami)");
    expect(result.kind).toBe("unknown");
    expect(result.allowed).toBe(false);
    // A backtick form is the same hole, not a different one.
    expect(classifyBashCommand("echo `whoami`").kind).toBe("unknown");
  });

  it("refuses a git subcommand that writes", async () => {
    const result = await approve("git commit -m done");
    expect(result.kind).toBe("mutating");
    expect(result.allowed).toBe(false);
    expect(classifyBashCommand("git push").kind).toBe("mutating");
  });

  it("refuses an unknown program rather than defaulting to yes", async () => {
    const result = await approve("./script.sh");
    expect(result.kind).toBe("unknown");
    expect(result.allowed).toBe(false);
    // Other shapes that must not slip through: sudo, absolute paths, -delete, unknown npm scripts.
    for (const command of ["sudo ls", "ls /etc", "find . -delete", "npm test", "curl http://example.invalid"]) {
      expect(classifyBashCommand(command).kind, command).not.toBe("read-only");
    }
    // `auto` approves it in a mode that claimed the risk away, which is the
    // difference between the two policies (standard still refuses high-risk bash).
    expect((await approve("npm test", "auto", "permissive")).allowed).toBe(true);
    expect((await approve("npm test", "auto", "standard")).allowed).toBe(false);
  });
});
