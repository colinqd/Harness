import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { runCrewCommand } from "@harness/cli/crew";
import { createWorkspace } from "./helpers.js";

const ENV_KEYS = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "MODEL", "HARNESS_MODEL"];

function isolateEnv(): () => void {
  const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  const savedForce = process.env.HARNESS_FORCE_MOCK;
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.HARNESS_FORCE_MOCK = "1";
  return () => {
    for (const key of ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (savedForce === undefined) delete process.env.HARNESS_FORCE_MOCK;
    else process.env.HARNESS_FORCE_MOCK = savedForce;
  };
}

function isolatedChildEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ENV_KEYS) delete env[key];
  env.HARNESS_FORCE_MOCK = "1";
  return env;
}

describe("crew CLI and demo", () => {
  it("prints the crew Report conclusion", async () => {
    const restore = isolateEnv();
    const workspace = createWorkspace();
    try {
      const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      try {
        const code = await runCrewCommand(["new", "summarize the repo", "--cwd", workspace.dir]);
        const output = spy.mock.calls.map((call) => String(call[0])).join("");
        expect(code).toBe(0);
        expect(output).toContain("thread");
        expect(output).toContain("conclusion");
        expect(output).toContain("mock provider received");
      } finally {
        spy.mockRestore();
      }
    } finally {
      workspace.cleanup();
      restore();
    }
  });

  it("stays offline when a key is present but HARNESS_FORCE_MOCK=1", async () => {
    const restore = isolateEnv();
    process.env.OPENAI_API_KEY = "fake-key-for-test";
    process.env.OPENAI_BASE_URL = "https://gateway.invalid/v1";
    let networkCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      networkCalls += 1;
      throw new Error("network disabled in test");
    }) as typeof fetch;

    const workspace = createWorkspace();
    try {
      const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      try {
        const code = await runCrewCommand(["new", "say hi", "--cwd", workspace.dir]);
        const output = spy.mock.calls.map((call) => String(call[0])).join("");
        expect(code).toBe(0);
        expect(output).toContain("provider mock");
        expect(networkCalls).toBe(0);
      } finally {
        spy.mockRestore();
      }
    } finally {
      globalThis.fetch = originalFetch;
      workspace.cleanup();
      restore();
    }
  });

  it("runs the demo end to end and prints five stages", () => {
    const output = execFileSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/demo.ts"], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 120_000,
      env: isolatedChildEnv(),
    });
    expect(output).toContain("provider: mock");
    for (const stage of ["[1/5]", "[2/5]", "[3/5]", "[4/5]", "[5/5]"]) {
      expect(output).toContain(stage);
    }
    expect(output).toContain("subagent report:");
    expect(output).toContain("fast-forward merged");
  });
});
