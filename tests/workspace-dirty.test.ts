import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ThreadRuntime, type ThreadEvent, type ThreadRunner } from "@harness/core";
import { runThreadCommand, workspaceDirtyLine } from "@harness/cli/thread";
import { readThreads, readTimeline } from "@harness/cli/web/board";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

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
  git(workspace.dir, ["init", "-q", "-b", "main"]);
  git(workspace.dir, ["config", "user.name", "harness-test"]);
  git(workspace.dir, ["config", "user.email", "test@example.com"]);
  git(workspace.dir, ["config", "core.autocrlf", "false"]);
  git(workspace.dir, ["add", "."]);
  git(workspace.dir, ["commit", "-qm", "base"]);
  return workspace;
}

/** Writes one file into whatever workspace the thread was given. */
function writingRunner(paths: string[], body = "left behind\n"): ThreadRunner {
  return async (thread) => {
    for (const path of paths) {
      const target = join(thread.workspace, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, body);
    }
    return { conclusion: "done" };
  };
}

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

describe("workspace_dirty", () => {
  it("records the untracked files a run left behind, with their sizes", async () => {
    const repo = createRepo();
    const runtime = new ThreadRuntime({ workspaceRoot: repo.dir });
    const thread = runtime.createThread({
      title: "leaves a scratch file",
      task: { goal: "do the thing", completionCriteria: ["c"] },
      runner: writingRunner(["tests/_parent_verify.test.js"]),
    });
    await runtime.whenIdle();

    const events = runtime.getThread(thread.id).events.filter((event) => event.type === "workspace_dirty");
    expect(events).toHaveLength(1);
    if (events[0]?.type !== "workspace_dirty") return;
    expect(events[0].files).toEqual([
      { path: "tests/_parent_verify.test.js", sizeBytes: Buffer.byteLength("left behind\n") },
    ]);
  });

  it("writes no event when the run leaves nothing behind", async () => {
    const repo = createRepo();
    const runtime = new ThreadRuntime({ workspaceRoot: repo.dir });
    const thread = runtime.createThread({
      title: "leaves nothing",
      task: { goal: "do the thing", completionCriteria: ["c"] },
      runner: async () => ({ conclusion: "done" }),
    });
    await runtime.whenIdle();

    const events = runtime.getThread(thread.id).events;
    expect(events.some((event) => event.type === "workspace_dirty")).toBe(false);
  });

  it("says nothing about a workspace that is not a git repository", async () => {
    const plain = createWorkspace();
    workspaces.push(plain);
    const runtime = new ThreadRuntime({ workspaceRoot: plain.dir });
    const thread = runtime.createThread({
      title: "not a repo",
      task: { goal: "do the thing", completionCriteria: ["c"] },
      workspace: plain.dir,
      workspaceKind: "directory",
      runner: writingRunner(["scratch.txt"]),
    });
    // The run itself must not fail because git could not be asked.
    await runtime.whenIdle();

    expect(runtime.getStatus(thread.id).status).not.toBe("failed");
    expect(runtime.getThread(thread.id).events.some((event) => event.type === "workspace_dirty")).toBe(false);
  });

  it("shows the files in the CLI closing output and in the web timeline", async () => {
    const repo = createRepo();
    const runtime = new ThreadRuntime({ workspaceRoot: repo.dir });
    const thread = runtime.createThread({
      title: "leaves a scratch test",
      task: { goal: "do the thing", completionCriteria: ["c"] },
      runner: writingRunner(["tests/_parent_verify.test.js"]),
    });
    await runtime.whenIdle();

    // CLI: the line the closing output prints for this very event.
    const events = runtime.getThread(thread.id).events;
    expect(workspaceDirtyLine(events)).toBe("dirty    本次留下 1 个未跟踪文件：tests/_parent_verify.test.js (12 B)");

    // ...and a clean run prints no dirty line at all.
    const clean = createRepo();
    const cleanLine = await capture(() =>
      runThreadCommand(["new", "say hi", "--cwd", clean.dir], {
        env: { ...process.env, HARNESS_FORCE_MOCK: "1" },
      }),
    );
    expect(cleanLine.code, cleanLine.stdout + cleanLine.stderr).toBe(0);
    expect(cleanLine.stdout).not.toContain("dirty");

    // Web: the same event on the thread timeline, in its own (warning) group.
    const row = readThreads(repo.dir).find((item) => item.id === thread.id);
    expect(row).toBeDefined();
    const entry = readTimeline(repo.dir, row!).find((item) => item.type === "workspace_dirty");
    expect(entry?.summary).toContain("tests/_parent_verify.test.js");
    expect(entry?.group).toBe("warn");
  });
});
