import { describe, expect, it } from "vitest";
import { OpenAIProvider, ProviderError, type CompletionRequest } from "@harness/core";

const request: CompletionRequest = {
  system: "system prompt",
  messages: [
    { role: "user", content: "inspect a.txt" },
    {
      role: "assistant",
      content: [{ type: "tool_call", id: "call-1", name: "read", input: { path: "a.txt" } }],
    },
    { role: "tool", toolCallId: "call-1", name: "read", content: "alpha" },
  ],
  tools: [{ name: "read", description: "read a file", inputSchema: { type: "object" } }],
};

describe("OpenAI-compatible provider", () => {
  it("maps the request to chat/completions and parses tool calls", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "done",
                tool_calls: [{ id: "call-2", type: "function", function: { name: "list", arguments: '{"path":"."}' } }],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 3 } },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const provider = new OpenAIProvider({
      baseUrl: "https://example.test/v1/",
      apiKey: "test-key",
      model: "test-model",
      fetchImpl,
    });
    const result = await provider.complete(request);

    expect(calls[0]?.url).toBe("https://example.test/v1/chat/completions");
    const body = calls[0]!.body;
    expect(body.model).toBe("test-model");
    const messages = body.messages as Array<Record<string, unknown>>;
    expect(messages[0]).toMatchObject({ role: "system", content: "system prompt" });
    expect(messages[2]).toMatchObject({ role: "assistant" });
    expect((messages[2]?.tool_calls as Array<{ function: { name: string } }>)[0]?.function.name).toBe("read");
    expect(messages[3]).toMatchObject({ role: "tool", tool_call_id: "call-1", content: "alpha" });

    expect(result.stopReason).toBe("tool_calls");
    expect(result.message.content).toEqual([
      { type: "text", text: "done" },
      { type: "tool_call", id: "call-2", name: "list", input: { path: "." } },
    ]);
    expect(result.usage).toEqual({ inputTokens: 20, outputTokens: 7, cacheReadTokens: 3 });
  });

  it("surfaces HTTP failures as ProviderError", async () => {
    const fetchImpl = (async () => new Response("bad key", { status: 401 })) as typeof fetch;
    const provider = new OpenAIProvider({
      baseUrl: "https://example.test/v1",
      apiKey: "bad",
      model: "m",
      fetchImpl,
    });
    await expect(provider.complete(request)).rejects.toMatchObject({ code: "provider_http", name: "ProviderError" });
    await expect(provider.complete(request)).rejects.toBeInstanceOf(ProviderError);
  });
});
