import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type HarnessConfig } from "@harness/core";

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

export function testConfig(workspace: string, overrides: Partial<HarnessConfig> = {}): HarnessConfig {
  return loadConfig({
    workspace,
    provider: "mock",
    model: "mock-1",
    systemPrompt: "test system prompt",
    approvalMode: "allow",
    maxSteps: 8,
    tokenBudget: 64_000,
    sessionDir: join(workspace, ".harness", "sessions"),
    ...overrides,
  });
}
