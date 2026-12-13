import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MockProvider,
  ThreadRuntime,
  renderTask,
  usageToCost,
  type ThreadRunner,
  type TaskInput,
} from "@harness/core";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

const TASK: TaskInput = {
  goal: "summarize the policy module",
  completionCriteria: ["return one conclusion sentence"],
  boundaries: ["do not edit files"],
  prerequisites: ["repository is checked out"],
};

function textRunner(provider: MockProvider): ThreadRunner {
  return async (_thread, task, signal) => {
    const completion = await provider.complete({
      system: "test child",
      messages: [{ role: "user", content: task ? renderTask(task) : "" }],
      tools: [],
      ...(signal ? { signal } : {}),
    });
    const text = completion.message.content
      .filter((block) => block.type === "text")
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("\n")
      .trim();
    return { conclusion: text || "done", cost: usageToCost(completion.usage) };
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

describe("ThreadRuntime", () => {
  let workspace: TestWorkspace;
  let runtime: ThreadRuntime;

  beforeEach(() => {
    workspace = createWorkspace();
    runtime = new ThreadRuntime({
      workspaceRoot: workspace.dir,
      maxConcurrent: 3,
    });
  });

  afterEach(() => workspace.cleanup());

  it("runs two threads in parallel with separate logs and workspaces", async () => {
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const makeRunner = (provider: MockProvider): ThreadRunner => async (thread, task, signal) => {
      started.push(thread.id);
      writeFileSync(join(thread.workspace, "marker.txt"), thread.id, "utf8");
      await gate;
      return await textRunner(provider)(thread, task, signal);
    };

    const a = runtime.createThread({
      title: "thread a",
      task: TASK,
      runner: makeRunner(new MockProvider({ turns: [{ message: { role: "assistant", content: [{ type: "text", text: "a" }] } }] })),
    });
    const b = runtime.createThread({
      title: "thread b",
      task: TASK,
      runner: makeRunner(new MockProvider({ turns: [{ message: { role: "assistant", content: [{ type: "text", text: "b" }] } }] })),
    });

    await waitFor(() => started.length === 2);
    expect(runtime.activeCount).toBe(2);
    expect(a.path).not.toBe(b.path);
    expect(a.workspace).not.toBe(b.workspace);
    expect(readFileSync(join(a.workspace, "marker.txt"), "utf8")).toBe(a.id);
    expect(readFileSync(join(b.workspace, "marker.txt"), "utf8")).toBe(b.id);

    release();
    await runtime.whenIdle();
    expect(runtime.getStatus(a.id).status).toBe("idle");
    expect(runtime.getStatus(b.id).status).toBe("idle");
    expect(readFileSync(a.path, "utf8")).not.toBe(readFileSync(b.path, "utf8"));
    expect(runtime.getThread(a.id).eventLogPath).toContain(join(".harness", "threads", a.id, "events.jsonl"));
  });

  it("puts the parent in waiting and wakes it when the child Report arrives", async () => {
    const parent = runtime.createThread({ title: "parent" });
    const provider = new MockProvider({
      turns: [{ message: { role: "assistant", content: [{ type: "text", text: "child result" }] } }],
    });
    const child = runtime.createThread({
      title: "child",
      parentId: parent.id,
      task: TASK,
      runner: textRunner(provider),
    });

    expect(runtime.getStatus(parent.id).status).toBe("waiting");
    await runtime.whenIdle();

    expect(runtime.getStatus(child.id).status).toBe("idle");
    expect(runtime.getStatus(parent.id).status).toBe("working");

    const completed = runtime.getThread(parent.id).events.find((event) => event.type === "child_completed");
    expect(completed).toMatchObject({ type: "child_completed", report: { conclusion: "child result" } });
    expect(runtime.getThread(parent.id).events.at(-1)).toMatchObject({
      type: "wake",
      source: "child_completed",
    });
    expect(provider.requests[0]?.messages).toHaveLength(1);
    expect(String(provider.requests[0]?.messages[0]?.content)).toContain("Completion criteria:");
  });

  it("wakes a waiting thread from a timer and records the wake event", () => {
    const thread = runtime.createThread({ title: "timed" });
    const dueAt = new Date(Date.now() + 60_000);
    runtime.wait(thread.id, "check back later", dueAt.toISOString());

    expect(runtime.getStatus(thread.id).status).toBe("waiting");
    expect(runtime.getStatus(thread.id).pendingTimer).toBe(dueAt.toISOString());
    expect(runtime.tick(new Date()).map((woken) => woken.id)).not.toContain(thread.id);
    expect(runtime.getStatus(thread.id).status).toBe("waiting");

    const woken = runtime.tick(new Date(dueAt.getTime() + 1_000));
    expect(woken.map((item) => item.id)).toContain(thread.id);
    expect(runtime.getStatus(thread.id).status).toBe("working");
    expect(runtime.getThread(thread.id).events.at(-1)).toMatchObject({
      type: "wake",
      source: "timer",
      detail: dueAt.toISOString(),
    });
  });

  it("reports child failure to the parent instead of leaving it waiting forever", async () => {
    const parent = runtime.createThread({ title: "parent" });
    const child = runtime.createThread({
      title: "failing child",
      parentId: parent.id,
      task: TASK,
      runner: async () => {
        throw new Error("provider exploded");
      },
    });

    await runtime.whenIdle();

    expect(runtime.getStatus(child.id).status).toBe("failed");
    expect(runtime.getStatus(parent.id).status).toBe("working");
    const failed = runtime.getThread(parent.id).events.find((event) => event.type === "child_failed");
    expect(failed).toMatchObject({ type: "child_failed", error: "provider exploded" });
    if (failed?.type === "child_failed") {
      expect(failed.report.conclusion).toContain("provider exploded");
    }
    expect(runtime.getThread(parent.id).events.at(-1)).toMatchObject({
      type: "wake",
      source: "child_completed",
    });
  });

  it("rebuilds status, messages, and pending timers from disk after a restart", async () => {
    const waiting = runtime.createThread({ title: "waiting" });
    runtime.sendMessage(waiting.id, "hello from the user", "user");
    const dueAt = new Date(Date.now() + 120_000).toISOString();
    runtime.wait(waiting.id, "waiting for timer", dueAt);

    const finished = runtime.createThread({
      title: "finished",
      task: TASK,
      runner: textRunner(new MockProvider({ turns: [{ message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }] })),
    });
    await runtime.whenIdle();

    const restarted = new ThreadRuntime({ workspaceRoot: workspace.dir, maxConcurrent: 3 });
    const recovered = restarted.getStatus(waiting.id);
    expect(recovered.status).toBe("waiting");
    expect(recovered.messages.map((message) => message.text)).toContain("hello from the user");
    expect(recovered.pendingTimer).toBe(dueAt);
    expect(recovered.eventLogPath).toBe(runtime.getStatus(waiting.id).eventLogPath);
    expect(restarted.getStatus(finished.id).status).toBe("idle");
    expect(restarted.listThreads().map((thread) => thread.id)).toEqual(
      expect.arrayContaining([waiting.id, finished.id]),
    );
  });

  it("queues the fourth thread instead of dropping it at the default limit of 3", async () => {
    const limited = new ThreadRuntime({ workspaceRoot: workspace.dir });
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner: ThreadRunner = async (thread) => {
      started.push(thread.id);
      await gate;
      return `done:${thread.title}`;
    };

    const threads = [1, 2, 3, 4].map((index) =>
      limited.createThread({ title: `thread ${index}`, task: TASK, runner }),
    );
    await waitFor(() => started.length === 3);

    expect(limited.activeCount).toBe(3);
    expect(limited.queuedCount).toBe(1);
    const statuses = threads.map((thread) => limited.getStatus(thread.id).status);
    expect(statuses.filter((status) => status === "working")).toHaveLength(3);
    expect(statuses.filter((status) => status === "waiting")).toHaveLength(1);

    release();
    await limited.whenIdle();
    expect(started).toHaveLength(4);
    expect(limited.listThreads().filter((thread) => thread.status === "idle")).toHaveLength(4);
  });
  it("reads a pre-tokens report cost without crashing the listing", () => {
    const workspace = createWorkspace();
    try {
      const dir = join(workspace.dir, ".harness", "threads", "th-legacy");
      mkdirSync(dir, { recursive: true });
      const lines = [
        { seq: 1, at: "2026-01-01T00:00:00.000Z", type: "thread", v: 1, id: "th-legacy", title: "old", workspace: workspace.dir, workspaceKind: "directory", model: "mock-1" },
        { seq: 2, at: "2026-01-01T00:00:01.000Z", type: "report", report: { conclusion: "old log", artifacts: [], asks: [], notes: [], cost: { inputTokens: 44, outputTokens: 15 } } },
      ];
      const content = lines.map((line) => JSON.stringify(line) + String.fromCharCode(10)).join("");
      writeFileSync(join(dir, "events.jsonl"), content);
      const legacy = new ThreadRuntime({ workspaceRoot: workspace.dir });
      const [info] = legacy.listThreads();
      expect(info!.id).toBe("th-legacy");
      expect(info!.cost.tokensByKind).toEqual({ input: 44, output: 15, cached: 0 });
      expect(info!.cost.tokens).toBe(59);
    } finally {
      workspace.cleanup();
    }
  });
});
