import { execFileSync } from "node:child_process";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  Agent,
  MockProvider,
  PermissionEngine,
  SessionStore,
  ThreadRuntime,
  createDefaultRegistry,
  createSafetyPolicy,
  describeUntracked,
  type ThreadEvent,
  type ThreadRunner,
  type UntrackedFile,
} from "@harness/core";
import { runThreadCommand, workspaceDirtyHint, workspaceDirtyLine } from "@harness/cli/thread";
import { readThreads, readTimeline } from "@harness/cli/web/board";
import { createWorkspace, testConfig, type TestWorkspace } from "./helpers.js";

const workspaces: TestWorkspace[] = [];
afterEach(() => {
  while (workspaces.length > 0) workspaces.pop()!.cleanup();
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createRepo(): TestWorkspace {
  const workspace = createWorkspace();
  workspaces.push(workspace);
  mkdirSync(join(workspace.dir, "src"), { recursive: true });
  writeFileSync(join(workspace.dir, "README.md"), "# repo\n");
  writeFileSync(join(workspace.dir, "src", "index.js"), "export const a = 1;\n");
  // Sessions and thread logs live under .harness: they are runtime state, not the
  // run's output, so a real project ignores them (and the report must agree).
  writeFileSync(join(workspace.dir, ".gitignore"), ".harness/\n");
  git(workspace.dir, ["init", "-q", "-b", "main"]);
  git(workspace.dir, ["config", "user.name", "harness-test"]);
  git(workspace.dir, ["config", "user.email", "test@example.com"]);
  git(workspace.dir, ["config", "core.autocrlf", "false"]);
  git(workspace.dir, ["add", "."]);
  git(workspace.dir, ["commit", "-qm", "base"]);
  return workspace;
}

const toolTurn = (id: string, name: string, input: Record<string, unknown>) => ({
  message: { role: "assistant" as const, content: [{ type: "tool_call" as const, id, name, input }] },
});
const textTurn = (text: string) => ({ message: { role: "assistant" as const, content: [{ type: "text" as const, text }] } });

/**
 * A runner that really calls tools, so the session log is the evidence the runtime
 * classifies from - a runner that just writes bytes proves nothing about origin.
 */
function agentRunner(turns: unknown[], sessionDir: string): ThreadRunner {
  return async (thread) => {
    // The agent works in the thread's workspace but logs to the shared session dir,
    // which is exactly how the CLI wires it (and what the runtime reads back).
    const config = testConfig(thread.workspace, { sessionDir });
    const session = new SessionStore(config.sessionDir).create({
      workspace: thread.workspace,
      provider: "mock",
      model: "mock-1",
    });
    const agent = new Agent({
      config,
      provider: new MockProvider({ turns: turns as never }),
      tools: createDefaultRegistry({ maxOutputChars: 10_000 }),
      permissions: new PermissionEngine({ policy: createSafetyPolicy({ mode: "permissive" }) }),
      session,
    });
    await agent.runTurn("do the task");
    return { conclusion: "done" };
  };
}

async function runOne(turns: unknown[]): Promise<{
  events: ReturnType<ThreadRuntime["getThread"]>["events"];
  repo: TestWorkspace;
  workspace: string;
}> {
  const repo = createRepo();
  // Same split as the CLI: the runtime and the agent share one session dir, so the
  // runtime can read back which tool wrote which file.
  const sessionDir = testConfig(repo.dir).sessionDir;
  const runtime = new ThreadRuntime({ workspaceRoot: repo.dir, sessionDir });
  const thread = runtime.createThread({
    title: "dirty run",
    task: { goal: "do the thing", completionCriteria: ["c"] },
    runner: agentRunner(turns, sessionDir),
  });
  await runtime.whenIdle();
  return { events: runtime.getThread(thread.id).events, repo, workspace: thread.workspace };
}

function dirtyFiles(events: readonly ThreadEvent[]): UntrackedFile[] {
  return events.flatMap((event) => (event.type === "workspace_dirty" ? event.files : []));
}

describe("workspace_dirty", () => {
  it("marks a file the write tool created as intentional work", async () => {
    const { events } = await runOne([
      toolTurn("w1", "write", { path: "tests/_parent_verify.test.js", content: "x\n" }),
      textTurn("wrote it"),
    ]);
    const files = dirtyFiles(events);
    expect(files).toEqual([{ path: "tests/_parent_verify.test.js", bytes: 2, origin: "write" }]);
  });

  it("marks a file the edit tool rewrote as intentional work, even after a write", async () => {
    const { events } = await runOne([
      toolTurn("w1", "write", { path: "notes.txt", content: "hello\n" }),
      toolTurn("e1", "edit", { path: "notes.txt", old_string: "hello", new_string: "hello world" }),
      textTurn("edited it"),
    ]);
    const files = dirtyFiles(events);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ path: "notes.txt", origin: "edit" });
  });

  it("marks a file produced by a shell redirect as left by shell", async () => {
    const { events, workspace } = await runOne([
      toolTurn("b1", "bash", { command: "echo shell > notes.txt" }),
      textTurn("ran it"),
    ]);
    const files = dirtyFiles(events);
    expect(files).toHaveLength(1);
    // The shell decides the bytes (newline, encoding): report what is on disk.
    expect(files[0]).toMatchObject({ path: "notes.txt", origin: "shell" });
    expect(files[0]!.bytes).toBe(statSync(join(workspace, "notes.txt")).size);
    expect(describeUntracked(files)).toBe(
      `0 written by tools (none) · 1 left by shell (notes.txt (${files[0]!.bytes} B))`,
    );
  });

  it("keeps the two kinds apart when a run produces both", async () => {
    const { events, workspace } = await runOne([
      toolTurn("w1", "write", { path: "src/format.js", content: "export const x = 1;\n" }),
      toolTurn("b1", "bash", { command: "echo stray > stray.txt" }),
      textTurn("done"),
    ]);
    const files = dirtyFiles(events);
    expect(files.map((file) => `${file.path}:${file.origin}`)).toEqual(["src/format.js:write", "stray.txt:shell"]);
    expect(files[0]!.bytes).toBe(statSync(join(workspace, "src/format.js")).size);
    expect(describeUntracked(files)).toBe(
      `1 written by tools (src/format.js) · 1 left by shell (stray.txt (${files[1]!.bytes} B))`,
    );
  });

  it("says nothing about a workspace that is not a git repository", async () => {
    const plain = createWorkspace();
    workspaces.push(plain);
    const sessionDir = testConfig(plain.dir).sessionDir;
    const runtime = new ThreadRuntime({ workspaceRoot: plain.dir, sessionDir });
    const thread = runtime.createThread({
      title: "not a repo",
      task: { goal: "do the thing", completionCriteria: ["c"] },
      workspace: plain.dir,
      workspaceKind: "directory",
      runner: agentRunner([toolTurn("w1", "write", { path: "scratch.txt", content: "x\n" }), textTurn("done")], sessionDir),
    });
    await runtime.whenIdle();

    expect(runtime.getStatus(thread.id).status).not.toBe("failed");
    expect(runtime.getThread(thread.id).events.some((event) => event.type === "workspace_dirty")).toBe(false);
  });

  it("warns when a file will be merged and is either scratch or outside allowedPaths", async () => {
    const written = await runOne([toolTurn("w1", "write", { path: "src/format.js", content: "x\n" }), textTurn("done")]);
    // Allowed tree, ordinary name: nothing to warn about.
    expect(workspaceDirtyHint(written.events, ["src/**", "tests/**"])).toBeUndefined();

    const scratch = await runOne([toolTurn("w1", "write", { path: "_tmp_peek.mjs", content: "x\n" }), textTurn("done")]);
    expect(workspaceDirtyHint(scratch.events, ["src/**", "tests/**"])).toContain("these files will be merged too");
    // ...and the same file is a warning even when nothing is configured to check.
    expect(workspaceDirtyHint(scratch.events, [])).toContain("move scratch files under .harness/tmp/");

    const outside = await runOne([toolTurn("w1", "write", { path: "scripts/migrate.mjs", content: "x\n" }), textTurn("done")]);
    expect(workspaceDirtyHint(outside.events, ["src/**", "tests/**"])).toContain("these files will be merged too");
    expect(workspaceDirtyHint(outside.events, [])).toBeUndefined();
  });

  it("shows tool-written files in the CLI output and shell files as a warning on the timeline", async () => {
    const written = await runOne([toolTurn("w1", "write", { path: "notes.txt", content: "hello\n" }), textTurn("done")]);
    const line = workspaceDirtyLine(written.events);
    expect(line).toContain("dirty    本次留下 1 个未跟踪文件");
    expect(line).toContain("1 个由 write/edit 工具创建，未提交：notes.txt (6 B)");
    expect(line).not.toContain("shell 或其他");

    // A clean run prints no dirty line at all.
    const clean = createRepo();
    const cleanRun = await capture(() =>
      runThreadCommand(["new", "say hi", "--cwd", clean.dir], {
        env: { ...process.env, HARNESS_FORCE_MOCK: "1" },
      }),
    );
    expect(cleanRun.code, cleanRun.stdout + cleanRun.stderr).toBe(0);
    expect(cleanRun.stdout).not.toContain("dirty");

    // Web: tool output is news (meta), a shell-made file is a warning.
    const rows = readThreads(written.repo.dir);
    const row = rows[0]!;
    const entry = readTimeline(written.repo.dir, row).find((item) => item.type === "workspace_dirty");
    expect(entry?.summary).toContain("1 written by tools (notes.txt)");
    expect(entry?.group).toBe("meta");

    const shellRun = await runOne([toolTurn("b1", "bash", { command: "echo shell > stray.txt" }), textTurn("done")]);
    const shellRow = readThreads(shellRun.repo.dir)[0]!;
    const shellEntry = readTimeline(shellRun.repo.dir, shellRow).find((item) => item.type === "workspace_dirty");
    expect(shellEntry?.group).toBe("warn");
  });
});

async function capture(run: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const outWrite = process.stdout.write.bind(process.stdout);
  const errWrite = process.stderr.write.bind(process.stderr);
  (process.stdout as unknown as { write: (chunk: string) => boolean }).write = (chunk: string) => {
    stdout += chunk;
    return true;
  };
  (process.stderr as unknown as { write: (chunk: string) => boolean }).write = (chunk: string) => {
    stderr += chunk;
    return true;
  };
  try {
    const code = await run();
    return { code, stdout, stderr };
  } finally {
    process.stdout.write = outWrite;
    process.stderr.write = errWrite;
  }
}

void dirname;
