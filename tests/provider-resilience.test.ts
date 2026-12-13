import { describe, expect, it } from "vitest";
import {
  OpenAIProvider,
  backoffDelayMs,
  parseRetryAfter,
  DEFAULT_RETRY_POLICY,
  ProviderError,
  type CompletionRequest,
  type ProviderRetryInfo,
} from "@harness/core";
import { createWorkspace, testConfig } from "./helpers.js";
import { Agent, createDefaultRegistry, PermissionEngine, SessionStore } from "@harness/core";
import { createSafetyPolicy } from "@harness/core";

const request: CompletionRequest = {
  system: "system prompt",
  messages: [{ role: "user", content: "hello" }],
  tools: [],
};

const okBody = JSON.stringify({
  choices: [{ message: { content: "done" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 3, completion_tokens: 2 },
});

function recordingSleep(): { waits: number[]; impl: (ms: number) => Promise<void> } {
  const waits: number[] = [];
  return {
    waits,
    impl: async (ms: number) => {
      waits.push(ms);
    },
  };
}

describe("provider retry policy", () => {
  it("backs off exponentially and caps the wait", () => {
    expect(backoffDelayMs(1, DEFAULT_RETRY_POLICY)).toBe(500);
    expect(backoffDelayMs(2, DEFAULT_RETRY_POLICY)).toBe(1000);
    expect(backoffDelayMs(3, DEFAULT_RETRY_POLICY)).toBe(2000);
    expect(backoffDelayMs(10, DEFAULT_RETRY_POLICY)).toBe(8000);
  });

  it("reads Retry-After as seconds or an HTTP date", () => {
    expect(parseRetryAfter("5")).toBe(5000);
    expect(parseRetryAfter("0")).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter("soon")).toBeUndefined();
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(parseRetryAfter("Thu, 01 Jan 2026 00:00:07 GMT", now)).toBe(7000);
  });
});

describe("provider resilience", () => {
  it("retries a 429 once and returns the successful completion", async () => {
    const calls: string[] = [];
    const fetchImpl = (async () => {
      calls.push("call");
      if (calls.length === 1) {
        return new Response("rate limited", { status: 429, headers: { "retry-after": "1" } });
      }
      return new Response(okBody, { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const sleep = recordingSleep();
    const retries: ProviderRetryInfo[] = [];
    const provider = new OpenAIProvider({
      baseUrl: "https://example.test/v1",
      apiKey: "k",
      model: "m",
      fetchImpl,
      sleepImpl: sleep.impl,
    });

    const result = await provider.complete({ ...request, onRetry: (info) => retries.push(info) });

    expect(calls).toHaveLength(2);
    expect(sleep.waits).toEqual([1000]);
    expect(retries).toEqual([{ attempt: 1, reason: "HTTP 429", waitMs: 1000, status: 429 }]);
    expect(result.message.content).toEqual([{ type: "text", text: "done" }]);
    expect(result.stopReason).toBe("end");
  });

  it("honors Retry-After in seconds instead of the backoff", async () => {
    const sleep = recordingSleep();
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) return new Response("slow down", { status: 429, headers: { "retry-after": "5" } });
      return new Response(okBody, { status: 200 });
    }) as typeof fetch;
    const provider = new OpenAIProvider({
      baseUrl: "https://example.test/v1",
      apiKey: "k",
      model: "m",
      fetchImpl,
      sleepImpl: sleep.impl,
    });

    await provider.complete(request);
    expect(sleep.waits).toEqual([5000]);
  });

  it("gives up after three retries on repeated 5xx and reports the attempt count", async () => {
    const calls: number[] = [];
    const fetchImpl = (async () => {
      calls.push(calls.length + 1);
      return new Response("upstream down", { status: 503 });
    }) as typeof fetch;
    const sleep = recordingSleep();
    const retries: ProviderRetryInfo[] = [];
    const provider = new OpenAIProvider({
      baseUrl: "https://example.test/v1",
      apiKey: "k",
      model: "m",
      fetchImpl,
      sleepImpl: sleep.impl,
    });

    const failure = await provider.complete({ ...request, onRetry: (info) => retries.push(info) }).catch((error) => error);

    expect(failure).toBeInstanceOf(ProviderError);
    expect(failure.code).toBe("provider_http");
    expect(failure.message).toContain("provider HTTP 503");
    expect(failure.message).toContain("gave up after 4 attempts (3 retries)");
    expect(calls).toHaveLength(4);
    expect(sleep.waits).toEqual([500, 1000, 2000]);
    expect(retries.map((info) => info.attempt)).toEqual([1, 2, 3]);
    expect(retries.map((info) => info.status)).toEqual([503, 503, 503]);
  });

  it("does not retry a 403 and says what to fix", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response("no access", { status: 403 });
    }) as typeof fetch;
    const sleep = recordingSleep();
    const retries: ProviderRetryInfo[] = [];
    const provider = new OpenAIProvider({
      baseUrl: "https://example.test/v1",
      apiKey: "k",
      model: "cool-model",
      fetchImpl,
      sleepImpl: sleep.impl,
    });

    const failure = await provider.complete({ ...request, onRetry: (info) => retries.push(info) }).catch((error) => error);

    expect(calls).toBe(1);
    expect(sleep.waits).toEqual([]);
    expect(retries).toEqual([]);
    expect(failure).toBeInstanceOf(ProviderError);
    expect(failure.code).toBe("provider_http");
    expect(failure.message).toContain("provider 403");
    expect(failure.message).toContain("cool-model");
    expect(failure.message).toContain("not retried");
  });

  it("does not retry a 401 and points at OPENAI_API_KEY", async () => {
    const fetchImpl = (async () => new Response("bad key", { status: 401 })) as typeof fetch;
    const sleep = recordingSleep();
    const provider = new OpenAIProvider({
      baseUrl: "https://example.test/v1",
      apiKey: "bad",
      model: "m",
      fetchImpl,
      sleepImpl: sleep.impl,
    });

    const failure = await provider.complete(request).catch((error) => error);
    expect(failure.code).toBe("provider_http");
    expect(failure.message).toContain("OPENAI_API_KEY");
    expect(sleep.waits).toEqual([]);
  });

  it("aborts a request that exceeds the timeout", async () => {
    const fetchImpl = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      })) as typeof fetch;
    const provider = new OpenAIProvider({
      baseUrl: "https://example.test/v1",
      apiKey: "k",
      model: "m",
      fetchImpl,
      timeoutMs: 20,
      maxRetries: 0,
    });

    const failure = await provider.complete(request).catch((error) => error);
    expect(failure).toBeInstanceOf(ProviderError);
    expect(failure.code).toBe("provider_timeout");
    expect(failure.message).toContain("provider timeout after 20ms");
    expect(failure.message).toContain("HARNESS_TIMEOUT_MS");
  });

  it("retries a network failure and logs the reason", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      if (calls === 1) throw new Error("connect ECONNREFUSED");
      return new Response(okBody, { status: 200 });
    }) as typeof fetch;
    const retries: ProviderRetryInfo[] = [];
    const provider = new OpenAIProvider({
      baseUrl: "https://example.test/v1",
      apiKey: "k",
      model: "m",
      fetchImpl,
      sleepImpl: async () => {},
    });

    const result = await provider.complete({ ...request, onRetry: (info) => retries.push(info) });
    expect(calls).toBe(2);
    expect(retries).toEqual([{ attempt: 1, reason: "network error", waitMs: 500 }]);
    expect(result.message.content).toEqual([{ type: "text", text: "done" }]);
  });

  it("records provider_retry in the session and the event stream", async () => {
    const workspace = createWorkspace();
    try {
      const config = testConfig(workspace.dir);
      const sessions = new SessionStore(config.sessionDir);
      const session = sessions.create({ workspace: config.workspace, provider: "openai", model: "m" });
      let calls = 0;
      const fetchImpl = (async () => {
        calls += 1;
        if (calls === 1) return new Response("busy", { status: 429 });
        return new Response(okBody, { status: 200 });
      }) as typeof fetch;
      const provider = new OpenAIProvider({
        baseUrl: "https://example.test/v1",
        apiKey: "k",
        model: "m",
        fetchImpl,
        sleepImpl: async () => {},
      });
      const events: string[] = [];
      const agent = new Agent({
        config,
        provider,
        tools: createDefaultRegistry(),
        permissions: new PermissionEngine({ policy: createSafetyPolicy({ mode: "permissive" }) }),
        session,
        onEvent: (event) => events.push(event.type),
      });

      const turn = await agent.runTurn("say hi");

      expect(turn.reason).toBe("completed");
      expect(turn.text).toBe("done");
      const retry = session.events.find((event) => event.type === "provider_retry");
      expect(retry).toMatchObject({ type: "provider_retry", attempt: 1, reason: "HTTP 429", waitMs: 500, status: 429 });
      expect(events).toContain("provider_retry");
    } finally {
      workspace.cleanup();
    }
  });
});
