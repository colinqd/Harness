import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ThreadRuntime } from "@harness/core";
import { startBoardServer, type BoardServer } from "@harness/cli/web/server";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

interface BoardGroup {
  workspace: string;
  repo: string;
  branch?: string;
  kind: string;
  threadIds: string[];
  active: number;
  needsYou: number;
  cost: { tokens: number };
  costText: string;
  lastActivity: string;
}

interface BoardBody {
  workspace: string;
  generatedAt: string;
  groups: BoardGroup[];
  totals: { threads: number; active: number; needsYou: number; text: string };
  gate: unknown[];
  automations: unknown[];
}

const running: BoardServer[] = [];

async function start(workspace: string, writeToken?: string): Promise<BoardServer> {
  const board = await startBoardServer({ workspace, port: 0, ...(writeToken ? { writeToken } : {}) });
  running.push(board);
  return board;
}

function createRuntime(workspace: TestWorkspace): ThreadRuntime {
  return new ThreadRuntime({ workspaceRoot: workspace.dir });
}

function addThread(runtime: ThreadRuntime, title: string, workspace?: string): string {
  return runtime.createThread({
    title,
    task: { goal: title, completionCriteria: ["one sentence"] },
    ...(workspace ? { workspace } : {}),
    runner: async () => ({ conclusion: "done", artifacts: [] }),
  }).id;
}

afterEach(async () => {
  while (running.length > 0) await running.pop()!.close();
});

describe("harness web /board", () => {
  it("serves the board page with one group per workspace", async () => {
    const workspace = createWorkspace();
    try {
      const runtime = createRuntime(workspace);
      addThread(runtime, "first");
      await runtime.whenIdle();
      const board = await start(workspace.dir);

      const response = await fetch(`${board.url}/board`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
      const page = await response.text();
      expect(page).toContain('class="board" id="board-rows"');
      expect(page).toContain('class="ws"');
      expect(page).toContain("任务看板");
      expect(page).toContain('href="/board" aria-current="page"');
      // The page is read-only and offers no write surface, even with the polling client script.
      expect(page).toContain("read-only");
      // No composer and no write control on the board itself.
      expect(page).not.toContain('id="message"');
      expect(page).not.toContain('id="cancel"');
    } finally {
      workspace.cleanup();
    }
  });

  it("aggregates two threads in two workspaces per group", async () => {
    const workspace = createWorkspace();
    try {
      const runtime = createRuntime(workspace);
      const nested = join(workspace.dir, "nested");
      mkdirSync(nested, { recursive: true });
      const outerId = addThread(runtime, "outer");
      const nestedId = addThread(runtime, "nested", nested);
      await runtime.whenIdle();
      const board = await start(workspace.dir);

      const body = (await (await fetch(`${board.url}/api/board`)).json()) as BoardBody;
      expect(body.groups.length).toBe(2);
      expect(body.totals.threads).toBe(2);
      expect(body.totals.active).toBe(0);

      const outer = body.groups.find((group) => group.threadIds.includes(outerId))!;
      const inner = body.groups.find((group) => group.threadIds.includes(nestedId))!;
      expect(outer).toBeDefined();
      expect(inner).toBeDefined();
      expect(outer.threadIds).toEqual([outerId]);
      expect(inner.threadIds).toEqual([nestedId]);
      expect(inner.repo).toBe("nested");
      // No git checkout in the fixture, so the branch is absent rather than invented.
      expect(outer.branch).toBeUndefined();
      for (const group of body.groups) {
        expect(typeof group.costText).toBe("string");
        expect(group.cost.tokens).toBeGreaterThanOrEqual(0);
        expect(typeof group.lastActivity).toBe("string");
        expect(group.needsYou).toBe(0);
      }

      const page = await (await fetch(`${board.url}/board`)).text();
      expect(page).toContain(outerId);
      expect(page).toContain(nestedId);
      expect(page).toContain("nested");
    } finally {
      workspace.cleanup();
    }
  });

  it("shows the empty state for a workspace with no threads", async () => {
    const workspace = createWorkspace();
    try {
      const board = await start(workspace.dir);
      const body = (await (await fetch(`${board.url}/api/board`)).json()) as BoardBody;
      expect(body.groups).toEqual([]);
      expect(body.totals).toMatchObject({ threads: 0, active: 0, needsYou: 0 });

      const page = await (await fetch(`${board.url}/board`)).text();
      expect(page).toContain('id="board-empty"');
      expect(page).toContain("还没有线程");
    } finally {
      workspace.cleanup();
    }
  });

  it("never renders the write token on the board page or in its JSON", async () => {
    const workspace = createWorkspace();
    try {
      const token = "board-secret-0123456789";
      const runtime = createRuntime(workspace);
      addThread(runtime, "with token");
      await runtime.whenIdle();
      const board = await start(workspace.dir, token);

      const page = await (await fetch(`${board.url}/board`)).text();
      expect(page).not.toContain(token);
      expect(page).toContain("read + write");

      const json = await (await fetch(`${board.url}/api/board`)).text();
      expect(json).not.toContain(token);
      const body = JSON.parse(json) as BoardBody;
      expect(body.groups.length).toBe(1);
      expect(Object.keys(body).sort()).toEqual([
        "automations",
        "gate",
        "generatedAt",
        "groups",
        "totals",
        "workspace",
      ]);
    } finally {
      workspace.cleanup();
    }
  });
});
