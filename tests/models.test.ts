import { describe, expect, it, vi } from "vitest";
import { DEFAULT_MODEL, OpenAIProvider, resolveModel } from "@harness/core";
import { runModelsCommand } from "@harness/cli/models";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const neverFetch: typeof fetch = () => {
  throw new Error("fetch should not be called");
};

describe("model resolution", () => {
  it("prefers --model over env and detection", async () => {
    const resolved = await resolveModel({
      explicit: "m-explicit",
      envModel: "m-env",
      apiKey: "key",
      baseUrl: "http://gateway-explicit",
      fetchImpl: neverFetch,
    });
    expect(resolved).toEqual({ model: "m-explicit", source: "explicit" });
  });

  it("prefers MODEL over detection", async () => {
    const resolved = await resolveModel({
      envModel: "m-env",
      apiKey: "key",
      baseUrl: "http://gateway-env",
      fetchImpl: neverFetch,
    });
    expect(resolved).toEqual({ model: "m-env", source: "env" });
  });

  it("detects the first model from /models once and caches it", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return jsonResponse({ data: [{ id: "m-first" }, { id: "m-second" }] });
    };
    const first = await resolveModel({
      apiKey: "key-cache",
      baseUrl: "http://gateway-detect",
      fetchImpl,
    });
    expect(first).toEqual({ model: "m-first", source: "detected" });

    const second = await resolveModel({
      apiKey: "key-cache",
      baseUrl: "http://gateway-detect",
      fetchImpl: neverFetch,
    });
    expect(second).toEqual({ model: "m-first", source: "detected" });
    expect(calls).toBe(1);
  });

  it("falls back to the default model without a key", async () => {
    const resolved = await resolveModel({ baseUrl: "http://gateway-none", fetchImpl: neverFetch });
    expect(resolved).toEqual({ model: DEFAULT_MODEL, source: "default" });
  });

  it("turns a model 403 into an actionable message", async () => {
    const provider = new OpenAIProvider({
      baseUrl: "http://gateway-403",
      apiKey: "key",
      model: "gpt-4o-mini",
      fetchImpl: async () =>
        jsonResponse({ error: { message: "该令牌无权访问模型 gpt-4o-mini" } }, 403),
    });
    await expect(
      provider.complete({ system: "", messages: [{ role: "user", content: "hi" }], tools: [] }),
    ).rejects.toMatchObject({ code: "provider_model_forbidden" });
    await expect(
      provider.complete({ system: "", messages: [{ role: "user", content: "hi" }], tools: [] }),
    ).rejects.toThrowError(/harness models[\s\S]*--model/);
  });
});

describe("harness models", () => {
  it("prints every model id from the gateway", async () => {
    const previous = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "test-key";
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const code = await runModelsCommand([], {
        fetchImpl: async () =>
          jsonResponse({ data: [{ id: "deepseek-ai/deepseek-v4.1-flash" }, { id: "gpt-4o-mini" }] }),
      });
      const output = spy.mock.calls.map((call) => String(call[0])).join("");
      expect(code).toBe(0);
      expect(output).toContain("deepseek-ai/deepseek-v4.1-flash");
      expect(output).toContain("gpt-4o-mini");
      expect(output).toContain("2 models");
    } finally {
      spy.mockRestore();
      if (previous === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previous;
    }
  });

  it("says the key is missing instead of guessing", async () => {
    const previous = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const code = await runModelsCommand([], { fetchImpl: neverFetch });
      const output = stderr.mock.calls.map((call) => String(call[0])).join("");
      // a missing key is an environment problem (3), not a failed task (1)
      expect(code).toBe(3);
      expect(output).toContain("OPENAI_API_KEY");
      expect(output).toContain("export OPENAI_API_KEY");
      expect(stdout.mock.calls).toHaveLength(0);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      if (previous !== undefined) process.env.OPENAI_API_KEY = previous;
    }
  });
});
