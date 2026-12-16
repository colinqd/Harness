import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  bashDescription,
  bashTool,
  createDefaultRegistry,
  findPosixShell,
  platformShell,
  posixSyntaxHint,
  unsupportedPosixSyntax,
  type ToolContext,
  type ToolRegistry,
} from "@harness/core";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

const onWindows = process.platform === "win32";
const posixShell = findPosixShell();

describe("bash tool shell semantics", () => {
  let workspace: TestWorkspace;
  let registry: ToolRegistry;
  let ctx: ToolContext;

  beforeEach(() => {
    workspace = createWorkspace();
    registry = createDefaultRegistry({ maxOutputChars: 4_000 });
    ctx = {
      workspace: workspace.dir,
      sessionId: "shell-session",
      overflowDir: join(workspace.dir, ".harness", "overflow", "shell-session"),
    };
  });

  afterEach(() => workspace.cleanup());

  it.skipIf(!onWindows)("rejects POSIX separators instead of handing them to the program", async () => {
    const result = await registry.execute("bash", { command: "ls -la src; ls -la tests", timeout_ms: 5_000 }, ctx, "s1");
    expect(result.isError).toBe(true);
    expect(result.content).toContain("cmd.exe");
    expect(result.content).toContain("&&");
    // It never ran: the old behaviour surfaced `ls: unknown option -- ;`.
    expect(result.content).not.toContain("unknown option");

    const substitution = await registry.execute("bash", { command: "echo $(date)", timeout_ms: 5_000 }, ctx, "s2");
    expect(substitution.isError).toBe(true);
    expect(substitution.content).toContain("$(");

    // Quoted text is an argument, not syntax.
    expect(unsupportedPosixSyntax('echo "a;b"')).toBeUndefined();
    expect(unsupportedPosixSyntax("echo a; echo b")).toBe(";");
  });

  it("runs && chains on every platform", async () => {
    const result = await registry.execute("bash", { command: "echo one && echo two", timeout_ms: 10_000 }, ctx, "s3");
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain("exit code: 0");
    expect(result.content).toContain("one");
    expect(result.content).toContain("two");
  });

  it("describes the shell the command will actually run in", () => {
    const shell = platformShell();
    expect(bashTool.description).toBe(bashDescription());
    expect(bashTool.description).toContain(shell.name);
    expect(bashTool.description).toContain("&&");
    if (onWindows) expect(bashTool.description).toContain("cmd.exe");
    else expect(bashTool.description).toContain("/bin/sh");
  });

  it.skipIf(!onWindows || !posixShell)("runs POSIX syntax through Git Bash when shell: posix is asked for", async () => {
    const result = await registry.execute(
      "bash",
      { command: 'printf "%s\\n" $((2+2))', shell: "posix", timeout_ms: 20_000 },
      ctx,
      "s4",
    );
    expect(result.isError).toBeFalsy();
    expect(result.content).toContain("exit code: 0");
    expect(result.content).toContain("4");
  });

  it("points at shell: posix when the platform shell cannot do it", () => {
    expect(findPosixShell({ ProgramFiles: "C:\\nope" }, "win32", () => false)).toBeUndefined();
    const hint = posixSyntaxHint(";", platformShell("win32"), "C:\\Program Files\\Git\\bin\\bash.exe");
    expect(hint).toContain("&&");
    expect(hint).toContain('shell: "posix"');
    expect(hint).toContain("bash.exe");
    // POSIX hosts never see the rejection path at all.
    expect(unsupportedPosixSyntax("echo a; echo b", "linux")).toBeUndefined();
  });
});
