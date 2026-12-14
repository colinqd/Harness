import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionStore, ThreadRuntime, ThreadStore, parseThreadFile } from "@harness/core";
import { startBoardServer, type BoardServer } from "@harness/cli/web/server";
import { WEB_ACTIONS_PATH } from "@harness/cli/web/actions";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

interface Fixture {
  workspace: TestWorkspace;
  runtime: ThreadRuntime;
  threadId: string;
  askId?: string;
}

const running: BoardServer[] = [];

afterEach(async () => {
  while (running.length > 0) await running.pop()!.close();
});

function createFixture(withAsk = false): Fixture {
  const workspace = createWorkspace();
  const runtime = new ThreadRuntime({ workspaceRoot: workspace.dir });
  // A runner that never settles keeps the thread in `working` while the board looks at it.
  const thread = runtime.createThread({
    title: "waiting thread",
    task: { goal: "decide something", completionCriteria: ["a decision"] },
    runner: () => new Promise(() => undefined),
  });
  const ask = withAsk
    ? runtime.ask(thread.id, {
        title: "Which database?",
        context: "The task names two storages.",
        options: ["sqlite", "postgres"],
        recommended: 0,
      })
    : undefined;
  return { workspace, runtime, threadId: thread.id, ...(ask ? { askId: ask.askId } : {}) };
}

function eventsOf(fixture: Fixture): string[] {
  const path = join(fixture.workspace.dir, ".harness", "threads", fixture.threadId, "events.jsonl");
  if (!existsSync(path)) return [];
  return parseThreadFile(readFileSync(path, "utf8")).events.map((event) => event.type);
}

function webActions(fixture: Fixture): Array<Record<string, unknown>> {
  const path = join(fixture.workspace.dir, ...WEB_ACTIONS_PATH);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function statusOf(fixture: Fixture): string {
  return new ThreadStore(join(fixture.workspace.dir, ".harness", "threads")).open(fixture.threadId).status;
}

async function start(fixture: Fixture, options: { write?: boolean } = {}): Promise<BoardServer> {
  const board = await startBoardServer({
    workspace: fixture.workspace.dir,
    port: 0,
    ...(options.write ? { writeToken: "test-token-0123456789" } : {}),
  });
  running.push(board);
  return board;
}

function post(board: BoardServer, path: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${board.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body ?? {}),
  });
}

describe("harness web --allow-write", () => {
  it("keeps the default board read-only: writes are 403 and no event is written", async () => {
    const fixture = createFixture();
    try {
      const board = await start(fixture);
      expect(board.writable).toBe(false);

      const response = await post(board, `/api/threads/${fixture.threadId}/cancel`, {});
      expect(response.status).toBe(403);
      expect(((await response.json()) as { error: string }).error).toContain("--allow-write");

      expect(eventsOf(fixture)).not.toContain("thread_cancelled");
      expect(webActions(fixture)).toEqual([]);
    } finally {
      fixture.workspace.cleanup();
    }
  });

  it("refuses a missing or wrong token, but accepts the right one", async () => {
    const fixture = createFixture();
    try {
      const board = await start(fixture, { write: true });
      expect(board.writable).toBe(true);
      const path = `/api/threads/${fixture.threadId}/cancel`;

      const missing = await post(board, path, {});
      expect(missing.status).toBe(403);
      expect(((await missing.json()) as { error: string }).error).toContain("X-Harness-Token");

      const wrong = await post(board, path, {}, { "x-harness-token": "not-the-token" });
      expect(wrong.status).toBe(403);
      expect(eventsOf(fixture)).not.toContain("thread_cancelled");

      const right = await post(board, path, {}, { "x-harness-token": "test-token-0123456789" });
      expect(right.status).toBe(200);
      const body = (await right.json()) as { ok: boolean; thread: { status: string } };
      expect(body.ok).toBe(true);
      expect(body.thread.status).toBe("failed");
      expect(eventsOf(fixture)).toContain("thread_cancelled");
      expect(statusOf(fixture)).toBe("failed");
    } finally {
      fixture.workspace.cleanup();
    }
  });

  it("writes a message and a wake so the thread can run again", async () => {
    // A waiting thread (it raised an ask) is exactly when a wake is needed.
    const fixture = createFixture(true);
    try {
      const board = await start(fixture, { write: true });
      const response = await post(
        board,
        `/api/threads/${fixture.threadId}/message`,
        { text: "please continue" },
        { "x-harness-token": "test-token-0123456789" },
      );
      expect(response.status).toBe(200);

      const path = join(fixture.workspace.dir, ".harness", "threads", fixture.threadId, "events.jsonl");
      const events = parseThreadFile(readFileSync(path, "utf8")).events;
      const message = events.find((event) => event.type === "message");
      expect(message).toMatchObject({ type: "message", from: "user", text: "please continue" });
      expect(events.map((event) => event.type)).toContain("wake");
      expect(webActions(fixture).at(-1)).toMatchObject({ type: "web_action", action: "message", ok: true });
    } finally {
      fixture.workspace.cleanup();
    }
  });

  it("answers an ask through the existing ask_resolved event", async () => {
    const fixture = createFixture(true);
    try {
      const board = await start(fixture, { write: true });
      const detailPage = await (await fetch(`${board.url}/t/${fixture.threadId}`)).text();
      expect(detailPage).toContain("Which database?");
      expect(detailPage).toContain("recommended");

      const api = (await (await fetch(`${board.url}/api/threads/${fixture.threadId}`)).json()) as {
        asks: Array<{ askId: string; title: string; options: string[]; recommended: number }>;
      };
      expect(api.asks).toHaveLength(1);
      expect(api.asks[0]).toMatchObject({ title: "Which database?", options: ["sqlite", "postgres"], recommended: 0 });

      const response = await post(
        board,
        `/api/threads/${fixture.threadId}/decision`,
        { askId: fixture.askId, answer: "sqlite" },
        { "x-harness-token": "test-token-0123456789" },
      );
      expect(response.status).toBe(200);

      const path = join(fixture.workspace.dir, ".harness", "threads", fixture.threadId, "events.jsonl");
      const events = parseThreadFile(readFileSync(path, "utf8")).events;
      expect(events.find((event) => event.type === "ask_resolved")).toMatchObject({
        type: "ask_resolved",
        decision: "answered",
        answer: "sqlite",
      });

      const after = (await (await fetch(`${board.url}/api/threads/${fixture.threadId}`)).json()) as { asks: unknown[] };
      expect(after.asks).toEqual([]);
      expect(webActions(fixture).at(-1)).toMatchObject({ action: "decision", ok: true });
    } finally {
      fixture.workspace.cleanup();
    }
  });

  it("refuses a write from another origin even with the right token", async () => {
    const fixture = createFixture();
    try {
      const board = await start(fixture, { write: true });
      const foreign = await post(
        board,
        `/api/threads/${fixture.threadId}/cancel`,
        {},
        { "x-harness-token": "test-token-0123456789", origin: "https://evil.example" },
      );
      expect(foreign.status).toBe(403);
      expect(((await foreign.json()) as { error: string }).error).toContain("origin");
      expect(eventsOf(fixture)).not.toContain("thread_cancelled");

      const sameOrigin = await post(
        board,
        `/api/threads/${fixture.threadId}/cancel`,
        {},
        { "x-harness-token": "test-token-0123456789", origin: board.url },
      );
      expect(sameOrigin.status).toBe(200);
    } finally {
      fixture.workspace.cleanup();
    }
  });

  it("never renders the token into the HTML", async () => {
    const fixture = createFixture();
    try {
      const board = await start(fixture, { write: true });
      for (const path of ["/", `/t/${fixture.threadId}`, `/api/threads/${fixture.threadId}`]) {
        const page = await (await fetch(`${board.url}${path}`)).text();
        expect(page).not.toContain("test-token-0123456789");
      }
      const page = await (await fetch(`${board.url}/t/${fixture.threadId}`)).text();
      expect(page).toContain('data-writable="true"');
      expect(page).toContain("cancel thread");
    } finally {
      fixture.workspace.cleanup();
    }
  });

  it("records every write attempt in .harness/web-actions.jsonl", async () => {
    const fixture = createFixture();
    try {
      const board = await start(fixture, { write: true });
      const token = { "x-harness-token": "test-token-0123456789" };

      await post(board, `/api/threads/${fixture.threadId}/message`, { text: "hi" }, token);
      await post(board, `/api/threads/${fixture.threadId}/message`, { text: "" }, token);
      await post(board, `/api/threads/${fixture.threadId}/cancel`, {}, token);

      const actions = webActions(fixture);
      expect(actions).toHaveLength(3);
      expect(actions[0]).toMatchObject({ type: "web_action", action: "message", threadId: fixture.threadId, ok: true });
      expect(actions[1]).toMatchObject({ action: "message", ok: false });
      expect(actions[2]).toMatchObject({ action: "cancel", ok: true });
      for (const action of actions) {
        expect(typeof action.at).toBe("string");
        expect(typeof action.ip).toBe("string");
      }
    } finally {
      fixture.workspace.cleanup();
    }
  });
});
