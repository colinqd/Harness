import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HarnessError, SessionStore, ThreadRuntime } from "@harness/core";
import { startBoardServer, type BoardServer } from "@harness/cli/web/server";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

interface Fixture {
  workspace: TestWorkspace;
  runtime: ThreadRuntime;
  threadId: string;
  sessionId: string;
}

const running: BoardServer[] = [];

async function start(fixture: Fixture, port = 0): Promise<BoardServer> {
  const board = await startBoardServer({ workspace: fixture.workspace.dir, port });
  running.push(board);
  return board;
}

function createFixture(): Fixture {
  const workspace = createWorkspace();
  const runtime = new ThreadRuntime({ workspaceRoot: workspace.dir });
  const thread = runtime.createThread({
    title: "summarize the repo",
    task: { goal: "say what this repo is", completionCriteria: ["one sentence"] },
    runner: async (run) => {
      run.append({ type: "message", from: "user", text: "please summarize" });
      return { conclusion: "a tiny repo", artifacts: [] };
    },
  });
  const session = new SessionStore(join(workspace.dir, ".harness", "sessions")).create({
    workspace: thread.workspace,
    provider: "mock",
    model: "mock-1",
  });
  session.append({ type: "user_message", text: "please summarize" });
  session.append({
    type: "tool_result",
    callId: "c1",
    name: "read",
    ok: false,
    content: "ENOENT: no such file",
  });
  return { workspace, runtime, threadId: thread.id, sessionId: session.id };
}

afterEach(async () => {
  while (running.length > 0) await running.pop()!.close();
});

describe("harness web (read-only board)", () => {
  it("lists threads with the fields the page renders", async () => {
    const fixture = createFixture();
    try {
      await fixture.runtime.whenIdle();
      const board = await start(fixture);
      const response = await fetch(`${board.url}/api/threads`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        threads: Array<Record<string, unknown>>;
        generatedAt: string;
      };
      expect(Array.isArray(body.threads)).toBe(true);
      expect(body.threads.length).toBe(1);
      const thread = body.threads[0]!;
      expect(Object.keys(thread).sort()).toEqual(
        [
          "cost",
          "costText",
          "events",
          "id",
          "model",
          "status",
          "title",
          "updatedAt",
          "workspace",
          "workspaceKind",
        ].sort(),
      );
      expect(thread.id).toBe(fixture.threadId);
      expect(thread.title).toBe("summarize the repo");
      expect(thread.model).toBe("mock-1");
      expect(typeof thread.costText).toBe("string");
      expect(typeof body.generatedAt).toBe("string");
    } finally {
      fixture.workspace.cleanup();
    }
  });

  it("returns one thread's events in log order", async () => {
    const fixture = createFixture();
    try {
      await fixture.runtime.whenIdle();
      const board = await start(fixture);
      const response = await fetch(`${board.url}/api/threads/${fixture.threadId}`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        thread: { id: string };
        events: Array<{ seq: number; at: string; type: string; source: string; group: string; summary: string }>;
      };
      expect(body.thread.id).toBe(fixture.threadId);
      expect(body.events.length).toBeGreaterThan(2);

      const threadEvents = body.events.filter((event) => event.source === "thread");
      const seqs = threadEvents.map((event) => event.seq);
      expect(seqs).toEqual([...seqs].sort((a, b) => a - b));

      const times = body.events.map((event) => event.at);
      expect(times).toEqual([...times].sort((a, b) => a.localeCompare(b)));

      expect(body.events.some((event) => event.type === "report")).toBe(true);
      const tool = body.events.find((event) => event.type === "tool_result");
      expect(tool).toMatchObject({ group: "tool" });
      expect(tool?.summary).toContain("read failed");
      expect(body.events.every((event) => typeof event.summary === "string")).toBe(true);

      const missing = await fetch(`${board.url}/api/threads/th-does-not-exist`);
      expect(missing.status).toBe(404);
    } finally {
      fixture.workspace.cleanup();
    }
  });

  it("refuses every write with 403 and has no file routes", async () => {
    const fixture = createFixture();
    try {
      const board = await start(fixture);
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        const response = await fetch(`${board.url}/api/threads`, { method });
        expect(response.status).toBe(403);
        expect(response.headers.get("allow")).toBe("GET, HEAD");
        const body = (await response.json()) as { error: string };
        expect(body.error).toContain("read-only");
        expect(body.error).toContain("--allow-write");
      }

      const traversal = await fetch(`${board.url}/etc/passwd`);
      expect(traversal.status).toBe(404);
      const file = await fetch(`${board.url}/.harness/threads/${fixture.threadId}/events.jsonl`);
      expect(file.status).toBe(404);
    } finally {
      fixture.workspace.cleanup();
    }
  });

  it("escapes thread and session log text in the HTML", async () => {
    const fixture = createFixture();
    try {
      const payload = "<script>alert(1)</script>";
      fixture.runtime.sendMessage(fixture.threadId, payload, "user");
      await fixture.runtime.whenIdle();
      const session = new SessionStore(join(fixture.workspace.dir, ".harness", "sessions")).resume(fixture.sessionId);
      session.append({ type: "error", message: `${payload} broke`, code: "test" });

      const board = await start(fixture);
      const page = await (await fetch(`${board.url}/t/${fixture.threadId}`)).text();

      expect(page).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
      expect(page).not.toContain("<script>alert(1)");
      expect(page).toContain("&lt;script&gt;alert(1)&lt;/script&gt; broke");

      const overview = await (await fetch(`${board.url}/`)).text();
      expect(overview).toContain("summarize the repo");
    } finally {
      fixture.workspace.cleanup();
    }
  });

  it("reports a busy port instead of silently failing", async () => {
    const fixture = createFixture();
    try {
      const first = await start(fixture);
      const error = await startBoardServer({ workspace: fixture.workspace.dir, port: first.port }).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(HarnessError);
      const harnessError = error as HarnessError;
      expect(harnessError.code).toBe("web_port_in_use");
      expect(harnessError.message).toContain(String(first.port));
      expect(harnessError.message).toContain("already in use");
      expect(harnessError.message).toContain("--port");
    } finally {
      fixture.workspace.cleanup();
    }
  });

  it("serves an empty board for a workspace with no .harness directory", async () => {
    const empty = createWorkspace();
    try {
      mkdirSync(join(empty.dir, "src"), { recursive: true });
      writeFileSync(join(empty.dir, "README.md"), "nothing here\n");
      expect(existsSync(join(empty.dir, ".harness"))).toBe(false);
      const board = await startBoardServer({ workspace: empty.dir, port: 0 });
      running.push(board);

      const overview = (await (await fetch(`${board.url}/api/threads`)).json()) as { threads: unknown[] };
      expect(overview.threads).toEqual([]);
      const page = await (await fetch(`${board.url}/`)).text();
      expect(page).toContain("harness board");
    } finally {
      empty.cleanup();
    }
  });
});
