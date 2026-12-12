import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type ConfigOverrides, type HarnessConfig } from "@harness/core";

export interface TestWorkspace {
  dir: string;
  cleanup(): void;
}

export function createWorkspace(): TestWorkspace {
  const created = mkdtempSync(join(tmpdir(), "harness-test-"));
  const dir = realpathSync.native(created);
  return {
    dir,
    cleanup: () => rmSync(created, { recursive: true, force: true }),
  };
}

export function testConfig(workspace: string, overrides: ConfigOverrides = {}): HarnessConfig {
  return loadConfig({
    workspace,
    provider: "mock",
    model: "mock-1",
    systemPrompt: "test system prompt",
    approvalMode: "allow",
    safety: { mode: "permissive" },
    maxSteps: 8,
    tokenBudget: 64_000,
    sessionDir: join(workspace, ".harness", "sessions"),
    ...overrides,
  });
}
