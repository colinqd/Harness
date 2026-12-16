import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  Agent,
  MockProvider,
  PermissionEngine,
  SessionStore,
  ThreadRuntime,
  createDefaultRegistry,
  createSafetyPolicy,
  replayThread,
  type ThreadRunner,
} from "@harness/core";
import { runDiffCommand, runForkCommand, runReplayCommand } from "@harness/cli/trace";
import { testConfig } from "./helpers.js";

interface Repo {
  dir: string;
  git(...args: string[]): string;
  cleanup(): void;
}

const repos: Repo[] = [];
afterEach(() => {
  while (repos.length > 0) repos.pop()!.cleanup();
});

function createRepo(): Repo {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "harness-trace-")));
  const config = join(dir, "gitconfig");
  writeFileSync(
    config,
    ["[user]", "\tname = harness-test", "\temail = test@example.com", "[init]", "\tdefaultBranch = main", ""].join("\n"),
  );
  const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), "# repo\n");
  writeFileSync(join(dir, ".gitignore"), ".harness/\n");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "index.js"), "export const a = 1;\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const repo = { dir, git, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  repos.push(repo);
  return repo;
}

const toolTurn = (id: string, name: string, input: Record<string, unknown>) => ({
  message: { role: "assistant" as const, content: [{ type: "tool_call" as const, id, name, input }] },
});
const textTurn = (text: string) => ({ message: { role: "assistant" as const, content: [{ type: "text" as const, text }] } });

function agentRunner(turns: unknown[], sessionDir: string): ThreadRunner {
  return async (thread) => {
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

async function finishedThread(
  repo: Repo,
  turns: unknown[],
  title = "trace run",
): Promise<{ runtime: ThreadRuntime; threadId: string }> {
  const sessionDir = testConfig(repo.dir).sessionDir;
  const runtime = new ThreadRuntime({ workspaceRoot: repo.dir, sessionDir });
  const thread = runtime.createThread({
    title,
    task: { goal: "read and write", completionCriteria: ["c"] },
    runner: agentRunner(turns, sessionDir),
  });
  await runtime.whenIdle();
  return { runtime, threadId: thread.id };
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

describe("replay, fork and diff", () => {
  it("replays a thread as turns and steps, with each step's verdict", async () => {
    const repo = createRepo();
    const { runtime, threadId } = await finishedThread(repo, [
      toolTurn("r1", "read", { path: "README.md" }),
      toolTurn("w1", "write", { path: "src/format.js", content: "export const x = 1;\n" }),
      toolTurn("b1", "bash", { command: "npm run missing" }),
      textTurn("done"),
    ]);

    const result = await capture(() => runReplayCommand([threadId, "--cwd", repo.dir]));
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`thread  ${threadId}`);
    expect(result.stdout).toContain("turn 1 ·");
    expect(result.stdout).toMatch(/1\. read README\.md → ok/);
    expect(result.stdout).toMatch(/2\. write src\/format\.js → ok/);
    expect(result.stdout).toMatch(/3\. bash npm run missing → failed/);
    // The task's own summary and the report both show up as part of the story.
    expect(result.stdout).toContain("read and write");

    const replay = replayThread({ events: runtime.getThread(threadId).events, sessionEvents: runtime.sessionEventsFor(threadId) });
    expect(replay.steps).toBe(3);
  });

  it("prints one step in full when asked for it", async () => {
    const repo = createRepo();
    const { threadId } = await finishedThread(repo, [
      toolTurn("r1", "read", { path: "README.md" }),
      toolTurn("w1", "write", { path: "src/format.js", content: "export const x = 1;\n" }),
      textTurn("done"),
    ]);

    const result = await capture(() => runReplayCommand([threadId, "--step", "2", "--cwd", repo.dir]));
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("step    2 ·");
    expect(result.stdout).toContain('"path": "src/format.js"');
    expect(result.stdout).toContain('"content": "export const x = 1;');
    // Only that step: the read is not in the output.
    expect(result.stdout).not.toContain("README.md");
  });

  it("can print the replay as JSON that parses", async () => {
    const repo = createRepo();
    const { threadId } = await finishedThread(repo, [toolTurn("r1", "read", { path: "README.md" }), textTurn("done")]);

    const result = await capture(() => runReplayCommand([threadId, "--json", "--cwd", repo.dir]));
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout.trim()) as { threadId: string; turns: Array<{ steps: Array<{ tool: string }> }> };
    expect(parsed.threadId).toBe(threadId);
    expect(parsed.turns.flatMap((turn) => turn.steps).map((step) => step.tool)).toEqual(["read"]);
  });

  it("forks a finished thread into its own worktree, copying the log up to the cut", async () => {
    const repo = createRepo();
    const { runtime, threadId } = await finishedThread(repo, [
      toolTurn("r1", "read", { path: "README.md" }),
      toolTurn("w1", "write", { path: "src/format.js", content: "export const x = 1;\n" }),
      textTurn("done"),
    ]);
    const source = runtime.getThread(threadId);
    const sourceEvents = source.events.length;
    const cut = 3;

    const result = await capture(() => runForkCommand([threadId, "--at", String(cut), "--cwd", repo.dir]));
    expect(result.code).toBe(0);
    const forkedId = /forked\s+\S+ @\d+ → (\S+)/.exec(result.stdout)?.[1];
    expect(forkedId).toBeDefined();

    const forked = runtime.getThread(forkedId!);
    expect(forked.id).not.toBe(threadId);
    expect(forked.startEvent()?.forkedFrom).toEqual({ id: threadId, seq: cut });
    expect(forked.events.some((event) => event.type === "forked_from")).toBe(true);
    // Copied events up to the cut, plus the header, forked_from and the waiting marker.
    const copied = forked.events.filter((event) => event.type !== "thread" && event.type !== "forked_from" && event.type !== "waiting");
    expect(copied).toHaveLength(cut - 1);
    expect(forked.events).toHaveLength(cut + 2);
    // Its own worktree, not the source's.
    expect(forked.workspaceKind).toBe("worktree");
    expect(forked.workspace).not.toBe(source.workspace);
    expect(forked.status).toBe("waiting");
    // The source is untouched.
    expect(runtime.getThread(threadId).events).toHaveLength(sourceEvents);
  });

  it("refuses to fork a thread that is still running", async () => {
    const repo = createRepo();
    const runtime = new ThreadRuntime({ workspaceRoot: repo.dir });
    const thread = runtime.createThread({
      title: "slow",
      task: { goal: "wait forever", completionCriteria: ["c"] },
      runner: () => new Promise(() => {}),
    });
    // Give the queue a tick to mark it running.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runtime.getStatus(thread.id).status).toBe("working");

    const error = await runtime.fork(thread.id, { at: 1 }).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ code: "thread_busy" });
    expect((error as Error).message).toContain("before forking");
  });

  it("finds the first place two runs disagree", async () => {
    const repo = createRepo();
    const first = await finishedThread(
      repo,
      [toolTurn("a1", "read", { path: "README.md" }), toolTurn("a2", "bash", { command: "npm test" }), textTurn("ok")],
      "run A",
    );
    const second = await finishedThread(
      repo,
      [toolTurn("b1", "read", { path: "README.md" }), toolTurn("b2", "bash", { command: "npm run build" }), textTurn("ok")],
      "run B",
    );

    const result = await capture(() =>
      runDiffCommand([first.threadId, second.threadId, "--cwd", repo.dir]),
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("first divergence at step 2");
    expect(result.stdout).toContain('"npm test"');
    expect(result.stdout).toContain('"npm run build"');
  });
});
