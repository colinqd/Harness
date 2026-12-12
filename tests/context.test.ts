import { describe, expect, it } from "vitest";
import { ContextManager, estimateTextTokens, estimateTokens, type Message } from "@harness/core";

describe("context budgeting", () => {
  it("estimates CJK text more conservatively than ASCII", () => {
    expect(estimateTextTokens("你好世界")).toBe(4);
    expect(estimateTextTokens("hello world")).toBeLessThanOrEqual(4);
    expect(estimateTextTokens("你好")).toBeGreaterThan(estimateTextTokens("ab"));
  });

  it("leaves a small history untouched", () => {
    const messages: Message[] = [
      { role: "user", content: "hello" },
      { role: "assistant", content: [{ type: "text", text: "hi" }] },
    ];
    const fit = new ContextManager({ tokenBudget: 10_000 }).fit(messages);
    expect(fit.messages).toHaveLength(2);
    expect(fit.droppedMessages).toBe(0);
    expect(fit.summary).toBeUndefined();
    expect(estimateTokens(fit.messages)).toBeLessThanOrEqual(10_000);
  });

  it("drops the oldest messages while keeping the recent tail", () => {
    const messages: Message[] = [];
    for (let index = 0; index < 40; index += 1) {
      messages.push({ role: "user", content: `question ${index} ${"x".repeat(200)}` });
      messages.push({ role: "assistant", content: [{ type: "text", text: `answer ${index} ${"y".repeat(200)}` }] });
    }
    const fit = new ContextManager({ tokenBudget: 1_200 }).fit(messages);
    expect(fit.droppedMessages).toBeGreaterThan(0);
    expect(fit.summary).toContain("compacted");
    expect(fit.estimatedTokens).toBeLessThanOrEqual(1_200);
    expect(fit.messages.length).toBeLessThan(messages.length);
    expect(fit.messages.at(-1)).toMatchObject({ role: "assistant" });
    expect(JSON.stringify(fit.messages.at(-1))).toContain("answer 39");
  });

  it("elides old tool output before dropping messages", () => {
    const big = "z".repeat(2_000);
    const messages: Message[] = [
      { role: "user", content: "start" },
      { role: "assistant", content: [{ type: "tool_call", id: "c1", name: "read", input: { path: "a" } }] },
      { role: "tool", toolCallId: "c1", name: "read", content: big },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      { role: "user", content: "again" },
      { role: "assistant", content: [{ type: "tool_call", id: "c2", name: "read", input: { path: "b" } }] },
      { role: "tool", toolCallId: "c2", name: "read", content: big },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ];
    const fit = new ContextManager({ tokenBudget: 900, keepRecentToolResults: 1 }).fit(messages);
    expect(fit.elidedToolResults).toBe(1);
    expect(fit.droppedMessages).toBe(0);
    expect(fit.estimatedTokens).toBeLessThanOrEqual(900);
    const toolMessages = fit.messages.filter((message) => message.role === "tool");
    expect(toolMessages[0]?.content).toContain("elided");
    expect(toolMessages[1]?.content).toBe(big);
  });

  it("clamps a single oversized user message", () => {
    const messages: Message[] = [{ role: "user", content: "q".repeat(100_000) }];
    const fit = new ContextManager({ tokenBudget: 1_000 }).fit(messages);
    expect(fit.estimatedTokens).toBeLessThanOrEqual(1_100);
    expect((fit.messages[0] as { content: string }).content).toContain("truncated");
  });
});
