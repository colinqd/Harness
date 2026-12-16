import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ThreadRuntime, createDefaultRegistry, type TaskInput, type ToolContext, type ToolRegistry } from "@harness/core";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

const task: TaskInput = {
  goal: "line endings must not decide whether an edit works",
  completionCriteria: ["the edit lands and the file keeps its ending"],
};

describe("line endings across the file tools", () => {
  let workspace: TestWorkspace;
  let registry: ToolRegistry;
  let ctx: ToolContext;

  beforeEach(() => {
    workspace = createWorkspace();
    registry = createDefaultRegistry({ maxOutputChars: 4_000 });
    ctx = {
      workspace: workspace.dir,
      sessionId: "eol-session",
      overflowDir: join(workspace.dir, ".harness", "overflow", "eol-session"),
    };
  });

  afterEach(() => workspace.cleanup());

  it("matches an LF old_string in a CRLF file and writes CRLF back", async () => {
    const path = join(workspace.dir, "crlf.js");
    writeFileSync(path, "const a = 1;\r\nconst b = 2;\r\n", "utf8");

    const result = await registry.execute("edit", { path: "crlf.js", old_string: "const b = 2;", new_string: "const b = 3;" }, ctx, "e1");
    expect(result.isError).toBeFalsy();

    const after = readFileSync(path, "utf8");
    expect(after).toBe("const a = 1;\r\nconst b = 3;\r\n");
    expect(after.replace(/\r\n/g, "")).not.toContain("\n");
  });

  it("leaves an LF file at LF", async () => {
    const path = join(workspace.dir, "lf.js");
    writeFileSync(path, "const a = 1;\nconst b = 2;\n", "utf8");

    const result = await registry.execute("edit", { path: "lf.js", old_string: "const b = 2;", new_string: "const b = 3;" }, ctx, "e2");
    expect(result.isError).toBeFalsy();
    expect(readFileSync(path, "utf8")).toBe("const a = 1;\nconst b = 3;\n");
  });

  it("keeps a lone \\r inside the content instead of treating it as a line ending", async () => {
    const path = join(workspace.dir, "mixed.txt");
    writeFileSync(path, "keep\rme\nsecond\n", "utf8");

    const edit = await registry.execute("edit", { path: "mixed.txt", old_string: "second", new_string: "third" }, ctx, "e3");
    expect(edit.isError).toBeFalsy();
    expect(readFileSync(path, "utf8")).toBe("keep\rme\nthird\n");

    const write = await registry.execute("write", { path: "mixed.txt", content: "still\rhere\nfourth\n" }, ctx, "e4");
    expect(write.isError).toBeFalsy();
    expect(readFileSync(path, "utf8")).toBe("still\rhere\nfourth\n");

    // A binary file is still refused, not silently rewritten.
    writeFileSync(join(workspace.dir, "bin.dat"), Buffer.from([0x00, 0x01, 0x0a, 0x02]));
    const binary = await registry.execute("read", { path: "bin.dat" }, ctx, "e5");
    expect(binary.isError).toBe(true);
    expect(binary.content).toContain("binary file not supported");
  });

  it("reports the file's own line ending in read metadata", async () => {
    writeFileSync(join(workspace.dir, "win.txt"), "one\r\ntwo\r\n", "utf8");
    writeFileSync(join(workspace.dir, "nix.txt"), "one\ntwo\n", "utf8");
    writeFileSync(join(workspace.dir, "one-line.txt"), "single", "utf8");

    const win = await registry.execute("read", { path: "win.txt" }, ctx, "e6");
    expect(win.isError).toBeFalsy();
    expect(win.content).not.toContain("\r");
    expect(win.metadata?.originalEol).toBe("\r\n");

    const nix = await registry.execute("read", { path: "nix.txt" }, ctx, "e7");
    expect(nix.metadata?.originalEol).toBe("\n");

    const oneLine = await registry.execute("read", { path: "one-line.txt" }, ctx, "e8");
    expect(oneLine.metadata?.originalEol).toBeNull();
  });
});

describe("worktrees pin LF in their own repo config", () => {
  let workspace: TestWorkspace;
  const worktrees: string[] = [];

  afterEach(() => {
    for (const path of worktrees.splice(0)) {
      try {
        execFileSync("git", ["worktree", "remove", "--force", path], { cwd: workspace.dir, stdio: "ignore" });
      } catch {
        /* already gone */
      }
    }
    workspace.cleanup();
  });

  function initRepository(root: string): void {
    execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "harness-test@example.invalid"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Harness Test"], { cwd: root, stdio: "ignore" });
    writeFileSync(join(root, "tracked.txt"), "base\n", "utf8");
    execFileSync("git", ["add", "tracked.txt"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: root, stdio: "ignore" });
  }

  it("writes core.autocrlf=false and core.eol=lf into the worktree's repo config", async () => {
    workspace = createWorkspace();
    mkdirSync(join(workspace.dir, ".harness"), { recursive: true });
    initRepository(workspace.dir);
    const runtime = new ThreadRuntime({ workspaceRoot: workspace.dir });
    const thread = runtime.createThread({ title: "eol", task, runner: async () => ({ conclusion: "done", artifacts: [] }) });
    worktrees.push(thread.workspace);
    await runtime.whenIdle();

    expect(thread.workspaceKind).toBe("worktree");
    const autocrlf = execFileSync("git", ["config", "--local", "core.autocrlf"], { cwd: thread.workspace, encoding: "utf8" }).trim();
    const eol = execFileSync("git", ["config", "--local", "core.eol"], { cwd: thread.workspace, encoding: "utf8" }).trim();
    expect(autocrlf).toBe("false");
    expect(eol).toBe("lf");
  });

  it("records the settings in a workspace_config thread event", async () => {
    workspace = createWorkspace();
    mkdirSync(join(workspace.dir, ".harness"), { recursive: true });
    initRepository(workspace.dir);
    const runtime = new ThreadRuntime({ workspaceRoot: workspace.dir });
    const thread = runtime.createThread({ title: "eol event", task, runner: async () => ({ conclusion: "done", artifacts: [] }) });
    worktrees.push(thread.workspace);
    await runtime.whenIdle();

    const event = runtime.getThread(thread.id).events.find((item) => item.type === "workspace_config");
    expect(event?.type).toBe("workspace_config");
    if (event?.type !== "workspace_config") return;
    expect(event.path).toBe(thread.workspace);
    expect(event.settings).toEqual({ "core.autocrlf": "false", "core.eol": "lf" });
    expect(event.ok).toBe(true);
    expect(event.error).toBeUndefined();
  });
});
