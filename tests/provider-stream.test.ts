import { describe, expect, it } from "vitest";
import {
  Agent,
  OpenAIProvider,
  ProviderStreamError,
  createDefaultRegistry,
  createSafetyPolicy,
  PermissionEngine,
  SessionStore,
  type AgentEvent,
  type CompletionRequest,
} from "@harness/core";
import { createWorkspace, testConfig } from "./helpers.js";

const request: CompletionRequest = {
  system: "system",
  messages: [{ role: "user", content: "hi" }],
  tools: [],
};

function sseResponse(chunks: string[], options: { breakAfter?: boolean; status?: number } = {}): Response {
  const encoder = new TextEncoder();
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) controller.enqueue(encoder.encode(chunks[index++]));
      else if (options.breakAfter) controller.error(new Error("socket hang up"));
      else controller.close();
    },
  });
  return new Response(body, {
    status: options.status ?? 200,
    headers: { "content-type": "text/event-stream" },
  });
}

const textChunk = (text: string): string => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;

describe("provider streaming", () => {
  it("requests SSE, forwards deltas and assembles the final message", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return sseResponse([
        textChunk("Hel"),
        textChunk("lo"),
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`,
        "data: [DONE]\n\n",
      ]);
    }) as typeof fetch;
    const deltas: string[] = [];
    const provider = new OpenAIProvider({
      baseUrl: "https://example.test/v1",
      apiKey: "k",
      model: "m",
      fetchImpl,
    });

    const result = await provider.complete({ ...request, onDelta: (delta) => deltas.push(delta.text) });

    expect(bodies[0]).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    expect(deltas).toEqual(["Hel", "lo"]);
    expect(result.message.content).toEqual([{ type: "text", text: "Hello" }]);
    expect(result.usage).toEqual({ inputTokens: 5, outputTokens: 2, cacheReadTokens: 0 });
    expect(result.stopReason).toBe("end");
  });

  it("reassembles frames that split across network chunks", async () => {
    const fetchImpl = (async () =>
      sseResponse(['data: {"choices":[{"delta":{"con', 'tent":"split"}}]}\n\ndata: [DONE]\n\n'])) as typeof fetch;
    const deltas: string[] = [];
    const provider = new OpenAIProvider({
      baseUrl: "https://example.test/v1",
      apiKey: "k",
      model: "m",
      fetchImpl,
    });

    const result = await provider.complete({ ...request, onDelta: (delta) => deltas.push(delta.text) });
    expect(deltas).toEqual(["split"]);
    expect(result.message.content).toEqual([{ type: "text", text: "split" }]);
  });

  it("aggregates tool_call fragments by index", async () => {
    const fetchImpl = (async () =>
      sseResponse([
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_a", function: { name: "read", arguments: "" } }] } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.txt"}' } }] } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
        "data: [DONE]\n\n",
      ])) as typeof fetch;
    const provider = new OpenAIProvider({
      baseUrl: "https://example.test/v1",
      apiKey: "k",
      model: "m",
      fetchImpl,
    });

    const result = await provider.complete(request);
    expect(result.message.content).toEqual([
      { type: "tool_call", id: "call_a", name: "read", input: { path: "a.txt" } },
    ]);
    expect(result.stopReason).toBe("tool_calls");
  });

  it("keeps the received text when the stream breaks mid-way", async () => {
    const fetchImpl = (async () =>
      sseResponse([textChunk("hello "), textChunk("wor")], { breakAfter: true })) as typeof fetch;
    const deltas: string[] = [];
    const provider = new OpenAIProvider({
      baseUrl: "https://example.test/v1",
      apiKey: "k",
      model: "m",
      fetchImpl,
    });

    const failure = await provider
      .complete({ ...request, onDelta: (delta) => deltas.push(delta.text) })
      .catch((error) => error);

    expect(failure).toBeInstanceOf(ProviderStreamError);
    expect(failure.code).toBe("provider_stream_broken");
    expect(failure.partialText).toBe("hello wor");
    expect(failure.message).toContain("stream broke after 9 chars");
    expect(failure.message).toContain("--no-stream");
    expect(deltas).toEqual(["hello ", "wor"]);
  });

  it("parses a JSON body when the gateway ignores stream: true", async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: "plain" }, finish_reason: "stop" }] }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      )) as typeof fetch;
    const deltas: string[] = [];
    const provider = new OpenAIProvider({
      baseUrl: "https://example.test/v1",
      apiKey: "k",
      model: "m",
      fetchImpl,
    });

    const result = await provider.complete({ ...request, onDelta: (delta) => deltas.push(delta.text) });
    expect(result.message.content).toEqual([{ type: "text", text: "plain" }]);
    expect(deltas).toEqual([]);
  });

  it("sends a single non-streaming request with stream disabled", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "plain" }, finish_reason: "stop" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const deltas: string[] = [];
    const provider = new OpenAIProvider({
      baseUrl: "https://example.test/v1",
      apiKey: "k",
      model: "m",
      stream: false,
      fetchImpl,
    });

    const result = await provider.complete({ ...request, onDelta: (delta) => deltas.push(delta.text) });
    expect(bodies[0]).not.toHaveProperty("stream");
    expect(bodies[0]).not.toHaveProperty("stream_options");
    expect(deltas).toEqual([]);
    expect(result.message.content).toEqual([{ type: "text", text: "plain" }]);
  });
});

describe("streaming inside the agent loop", () => {
  function streamingAgent(workspace: string, chunks: string[], options: { breakAfter?: boolean } = {}) {
    const config = testConfig(workspace);
    const sessions = new SessionStore(config.sessionDir);
    const session = sessions.create({ workspace: config.workspace, provider: "openai", model: "m" });
    const fetchImpl = (async () => sseResponse(chunks, options)) as typeof fetch;
    const provider = new OpenAIProvider({
      baseUrl: "https://example.test/v1",
      apiKey: "k",
      model: "m",
      fetchImpl,
    });
    const events: AgentEvent[] = [];
    const agent = new Agent({
      config,
      provider,
      tools: createDefaultRegistry(),
      permissions: new PermissionEngine({ policy: createSafetyPolicy({ mode: "permissive" }) }),
      session,
      onEvent: (event) => events.push(event),
    });
    return { agent, events, session };
  }

  it("emits deltas once and marks the final text as streamed", async () => {
    const workspace = createWorkspace();
    try {
      const { agent, events } = streamingAgent(workspace.dir, [
        textChunk("Hel"),
        textChunk("lo"),
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
        "data: [DONE]\n\n",
      ]);

      const turn = await agent.runTurn("hi");

      const deltas = events.filter((event) => event.type === "assistant_delta").map((event) => event.text);
      expect(deltas).toEqual(["Hel", "lo"]);
      const assistant = events.find((event) => event.type === "assistant");
      expect(assistant).toMatchObject({ type: "assistant", text: "Hello", streamed: true });
      expect(turn.text).toBe("Hello");
    } finally {
      workspace.cleanup();
    }
  });

  it("keeps partial text in the session when the stream breaks", async () => {
    const workspace = createWorkspace();
    try {
      const { agent, session } = streamingAgent(workspace.dir, [textChunk("partial answer")], {
        breakAfter: true,
      });

      const failure = await agent.runTurn("hi").catch((error) => error);
      expect(failure.code).toBe("provider_stream_broken");

      const message = session.events.find((event) => event.type === "assistant_message");
      expect(message).toMatchObject({
        type: "assistant_message",
        blocks: [{ type: "text", text: "partial answer" }],
      });
      const error = session.events.find((event) => event.type === "error");
      expect(error).toMatchObject({ type: "error", code: "provider_stream_broken" });
      expect(session.events.at(-1)).toMatchObject({ type: "turn_end", reason: "error" });
    } finally {
      workspace.cleanup();
    }
  });
});
