import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CrewRuntime,
  MockProvider,
  SessionStore,
  ThreadRuntime,
  type CrewTaskInput,
} from "@harness/core";
import { createWorkspace, testConfig, type TestWorkspace } from "./helpers.js";

function textTurn(text: string) {
  return { message: { role: "assistant" as const, content: [{ type: "text" as const, text }] } };
}

function toolTurn(name: string, id: string, input: Record<string, unknown>) {
  return {
    message: {
      role: "assistant" as const,
      content: [{ type: "tool_call" as const, id, name, input }],
    },
  };
}

const task: CrewTaskInput = {
  goal: "统一报告结构",
  done_criteria: ["tests/crew-lifecycle.test.ts 全绿"],
};

const ask = {
  title: "选哪个 store",
  context: "两个方案都能满足验收，代价不同。",
  options: [
    { label: "SQLite", does: "单文件" },
    { label: "JSONL", does: "零依赖" },
  ],
  recommended: 0,
};

const MINUTE = 60_000;

describe("crew ask expiry and owner lease", () => {
  let workspace: TestWorkspace;
  let config: ReturnType<typeof testConfig>;
  let sessionStore: SessionStore;
  let runtime: ThreadRuntime;
  let parentSession: ReturnType<SessionStore["create"]>;
  let clock: { at: number };

  beforeEach(() => {
    workspace = createWorkspace();
    config = testConfig(workspace.dir);
    sessionStore = new SessionStore(config.sessionDir);
    runtime = new ThreadRuntime({ workspaceRoot: config.workspace });
    parentSession = sessionStore.create({ workspace: config.workspace, provider: "mock", model: "mock-1" });
    clock = { at: Date.parse("2026-01-01T00:00:00Z") };
  });

  afterEach(() => workspace.cleanup());

  const makeCrew = (provider: MockProvider) =>
    new CrewRuntime({
      runtime,
      config,
      provider,
      now: () => new Date(clock.at),
      askTtlSeconds: 30 * 60,
      ownerLeaseSeconds: 60 * 60,
    });

  const askProvider = () =>
    new MockProvider({ turns: [toolTurn("raise_ask", "ask-1", ask), textTurn("crew conclusion")] });

  it("expires an unanswered ask and stops blocking the parent", async () => {
    const crew = makeCrew(askProvider());
    const result = await crew.spawn({ task, parentSession });

    expect(crew.pendingAsks(result.threadId)).toHaveLength(1);
    clock.at += 31 * MINUTE;

    expect(crew.pendingAsks(result.threadId)).toHaveLength(0);
    expect(crew.expiredAsks(result.threadId)).toHaveLength(1);
    expect(parentSession.events.some((event) => event.type === "crew_ask_expired")).toBe(true);
    expect(() => crew.assertAsksSettled(result.threadId)).not.toThrow();
    await expect(async () =>
      crew.answerAsk(result.threadId, { askTitle: ask.title, decision: "SQLite", by: "parent" }),
    ).rejects.toMatchObject({ code: "crew_ask_expired" });
  });

  it("releases an expired owner lease so another writer can claim", async () => {
    const crew = makeCrew(new MockProvider({ turns: [textTurn("crew conclusion")] }));
    const result = await crew.spawn({ task, parentSession });
    const original = crew.ownerFor(result.threadId)!;

    clock.at += 61 * MINUTE;
    const owner = crew.claimOwner(result.threadId, "crew-b");

    expect(owner.owner).toBe("crew-b");
    const released = parentSession.events.find((event) => event.type === "crew_owner_released");
    expect(released).toMatchObject({ type: "crew_owner_released", from: original });
    expect(parentSession.events.some((event) => event.type === "crew_owner_changed")).toBe(true);
  });

  it("keeps the lease alive when the owner renews it", async () => {
    const crew = makeCrew(new MockProvider({ turns: [textTurn("crew conclusion")] }));
    const result = await crew.spawn({ task, parentSession });
    const owner = crew.ownerFor(result.threadId)!;

    clock.at += 30 * MINUTE;
    crew.renewOwner(result.threadId, owner);
    expect(parentSession.events.some((event) => event.type === "crew_owner_renewed")).toBe(true);

    clock.at += 40 * MINUTE;
    expect(() => crew.claimOwner(result.threadId, "crew-b")).toThrowError(/owned by/);
    expect(crew.ownerFor(result.threadId)).toBe(owner);
  });

  it("restores expiry state after a restart without restarting the clock", async () => {
    const crew = makeCrew(askProvider());
    const result = await crew.spawn({ task, parentSession });
    clock.at += 31 * MINUTE;

    const restarted = new CrewRuntime({
      runtime,
      config,
      provider: new MockProvider(),
      now: () => new Date(clock.at),
      askTtlSeconds: 30 * 60,
      ownerLeaseSeconds: 60 * 60,
    });
    restarted.recover(parentSession);

    expect(restarted.expiredAsks(result.threadId)).toHaveLength(1);
    expect(restarted.pendingAsks(result.threadId)).toHaveLength(0);
    expect(() => restarted.assertAsksSettled(result.threadId)).not.toThrow();

    const expiredEvents = parentSession.events.filter((event) => event.type === "crew_ask_expired");
    expect(expiredEvents).toHaveLength(1);

    restarted.expiredAsks(result.threadId);
    expect(parentSession.events.filter((event) => event.type === "crew_ask_expired")).toHaveLength(1);
  });
});
