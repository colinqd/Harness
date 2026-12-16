import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MockProvider, ThreadRuntime, type ThreadRunner } from "@harness/core";
import { conversationRunner } from "@harness/cli/thread";
import { testConfig } from "./helpers.js";

const repos: Array<{ dir: string; cleanup(): void }> = [];
afterEach(() => {
  while (repos.length > 0) repos.pop()!.cleanup();
});

function createRepo() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "harness-conv-")));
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
  git("add", ".");
  git("commit", "-qm", "base");
  const repo = { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  repos.push(repo);
  return repo;
}

function textTurn(text: string) {
  return { message: { role: "assistant" as const, content: [{ type: "text" as const, text }] } };
}

async function firstAndSecondTurn(): Promise<{
  runtime: ThreadRuntime;
  threadId: string;
  provider: MockProvider;
  runner: ThreadRunner;
}> {
  const repo = createRepo();
  const config = testConfig(repo.dir);
  const provider = new MockProvider({ turns: [textTurn("ALPHA"), textTurn("BRAVO")] as never });
  const runner = conversationRunner(provider, config);
  const runtime = new ThreadRuntime({ workspaceRoot: repo.dir, sessionDir: config.sessionDir });
  const thread = runtime.createThread({
    title: "two turns",
    task: { goal: "Reply with exactly: ALPHA", completionCriteria: ["c"] },
    runner,
  });
  await runtime.whenIdle();

  runtime.sendMessage(thread.id, "Reply with exactly: BRAVO", "user");
  runtime.run(thread.id, runner);
  await runtime.whenIdle();
  return { runtime, threadId: thread.id, provider, runner };
}

describe("multi-turn threads", () => {
  it("answers the new message instead of re-running the original task", async () => {
    const { provider } = await firstAndSecondTurn();
    expect(provider.requests).toHaveLength(2);
    const second = provider.requests[1]!;
    const lastUser = [...second.messages].reverse().find((message) => message.role === "user");
    expect(lastUser?.content).toBe("Reply with exactly: BRAVO");
    // The first request still carried the task, so the goal really did change.
    const firstUser = provider.requests[0]!.messages.find((message) => message.role === "user");
    expect(firstUser?.content).toContain("Reply with exactly: ALPHA");
  });

  it("carries the previous turn's reply as context", async () => {
    const { provider } = await firstAndSecondTurn();
    const second = provider.requests[1]!;
    // Content is a block list once tools are in play: flatten it before asserting.
    const flatten = (content: unknown): string =>
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .map((block) =>
                typeof block === "object" && block !== null && "text" in block ? String((block as { text: unknown }).text) : "",
              )
              .join("")
          : JSON.stringify(content);
    const assistant = second.messages.filter((message) => message.role === "assistant").map((message) => flatten(message.content));
    expect(assistant.join("\n")).toContain("ALPHA");
  });

  it("writes a report for every turn, not just the first", async () => {
    const { runtime, threadId } = await firstAndSecondTurn();
    const events = runtime.getThread(threadId).events;
    const reports = events.filter((event) => event.type === "report");
    expect(reports).toHaveLength(2);
    expect(runtime.reportFor(threadId)?.conclusion).toBe("BRAVO");
  });

  it("ends the second turn idle rather than stuck in working", async () => {
    const { runtime, threadId } = await firstAndSecondTurn();
    expect(runtime.getStatus(threadId).status).toBe("idle");
    const events = runtime.getThread(threadId).events;
    expect(events.at(-1)?.type).toBe("report");
  });

  it("adds each turn's tokens to the thread total", async () => {
    const { runtime, threadId } = await firstAndSecondTurn();
    const usages = runtime
      .getThread(threadId)
      .events.filter((event) => event.type === "provider_usage")
      .map((event) => (event.type === "provider_usage" ? event.usage : undefined));
    expect(usages).toHaveLength(2);
    const [first, second] = usages;
    // The second turn carries history, so its prompt cannot be the same size.
    expect(second!.inputTokens).toBeGreaterThan(first!.inputTokens);
    const total = runtime.getStatus(threadId).cost.tokens;
    expect(total).toBe(
      usages.reduce((sum, usage) => sum + (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0) + (usage?.cacheReadTokens ?? 0), 0),
    );
  });
});
