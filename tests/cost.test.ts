import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BUILTIN_PRICING,
  costOf,
  formatCost,
  loadPricing,
  tokensOf,
  type PriceTable,
  SessionStore,
  ThreadStore,
} from "@harness/core";
import { createWorkspace, testConfig } from "./helpers.js";

function storeFor(workspace: string, pricing?: PriceTable): ThreadStore {
  const root = join(workspace, ".harness", "threads");
  mkdirSync(root, { recursive: true });
  return new ThreadStore(root, pricing ? { pricing } : {});
}

describe("cost accounting", () => {
  it("sums usage into input, output and cached tokens", () => {
    const workspace = createWorkspace();
    try {
      const store = storeFor(workspace.dir);
      const thread = store.create({ title: "sum", workspace: workspace.dir, model: "deepseek-v4.1-flash" });
      thread.append({
        type: "provider_usage",
        usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 300 },
        model: "deepseek-v4.1-flash",
      });
      thread.append({
        type: "provider_usage",
        usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 0 },
        model: "deepseek-v4.1-flash",
      });

      const cost = store.info(thread).cost;
      expect(cost.tokensByKind).toEqual({ input: 1500, output: 300, cached: 300 });
      expect(cost.tokens).toBe(2100);
      // 1500 * 0.30 + 300 * 1.20 + 300 * 0.006 per million tokens
      expect(cost.dollars).toBeCloseTo((1500 * 0.3 + 300 * 1.2 + 300 * 0.006) / 1_000_000, 12);
      expect(formatCost(cost)).toContain("2100 tok (in 1500 / out 300 / cached 300)");
    } finally {
      workspace.cleanup();
    }
  });

  it("reports unknown, never zero, for a model without a price", () => {
    const workspace = createWorkspace();
    try {
      const pricing = loadPricing(workspace.dir);
      const cost = costOf({ inputTokens: 900, outputTokens: 100, cacheReadTokens: 0 }, "mystery-model", pricing);

      expect(cost.dollars).toBeUndefined();
      expect(cost.tokens).toBe(1000);
      expect(formatCost(cost)).toContain("unknown");
      expect(formatCost(cost)).not.toContain("$0");

      const store = storeFor(workspace.dir, pricing);
      const thread = store.create({ title: "unknown", workspace: workspace.dir, model: "mystery-model" });
      thread.append({
        type: "provider_usage",
        usage: { inputTokens: 900, outputTokens: 100, cacheReadTokens: 0 },
        model: "mystery-model",
      });
      expect(store.info(thread).cost.dollars).toBeUndefined();
    } finally {
      workspace.cleanup();
    }
  });

  it("rolls a child thread's cost into its parent", () => {
    const workspace = createWorkspace();
    try {
      const store = storeFor(workspace.dir);
      const parent = store.create({ title: "parent", workspace: workspace.dir, model: "deepseek-v4.1-flash" });
      const child = store.create({
        title: "child",
        workspace: workspace.dir,
        model: "deepseek-v4.1-flash",
        parentId: parent.id,
      });
      parent.append({
        type: "provider_usage",
        usage: { inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0 },
        model: "deepseek-v4.1-flash",
      });
      child.append({
        type: "provider_usage",
        usage: { inputTokens: 0, outputTokens: 500, cacheReadTokens: 0 },
        model: "deepseek-v4.1-flash",
      });

      const listed = store.list();
      const parentInfo = listed.find((info) => info.id === parent.id)!;
      const childInfo = listed.find((info) => info.id === child.id)!;

      expect(parentInfo.ownCost.tokensByKind).toEqual({ input: 1000, output: 0, cached: 0 });
      expect(parentInfo.cost.tokensByKind).toEqual({ input: 1000, output: 500, cached: 0 });
      expect(parentInfo.cost.dollars).toBeCloseTo((1000 * 0.3 + 500 * 1.2) / 1_000_000, 12);
      expect(childInfo.cost.tokensByKind).toEqual({ input: 0, output: 500, cached: 0 });
    } finally {
      workspace.cleanup();
    }
  });

  it("falls back to builtin prices when the pricing file is missing", () => {
    const workspace = createWorkspace();
    try {
      const pricing = loadPricing(workspace.dir);
      expect(pricing.source).toBe("builtin");
      expect(pricing.priceFor("deepseek-v4.1-flash")).toEqual({ input: 0.3, output: 1.2, cached: 0.006 });
      expect(BUILTIN_PRICING["deepseek-v4.1-flash"]).toEqual({ input: 0.3, output: 1.2, cached: 0.006 });
    } finally {
      workspace.cleanup();
    }
  });

  it("prefers .harness/pricing.json and reports a broken file", () => {
    const workspace = createWorkspace();
    try {
      mkdirSync(join(workspace.dir, ".harness"), { recursive: true });
      const file = join(workspace.dir, ".harness", "pricing.json");
      writeFileSync(
        file,
        JSON.stringify({ models: { "mystery-model": { input: 1, output: 2, cached: 0.5 } }, fallback: { input: 9, output: 9, cached: 0 } }),
      );
      const pricing = loadPricing(workspace.dir);
      expect(pricing.source).toBe("file");
      expect(pricing.priceFor("mystery-model")).toEqual({ input: 1, output: 2, cached: 0.5 });
      expect(pricing.priceFor("deepseek-v4.1-flash")).toEqual({ input: 9, output: 9, cached: 0 });

      writeFileSync(file, "{not json");
      const broken = loadPricing(workspace.dir);
      expect(broken.source).toBe("builtin");
      expect(broken.warning).toContain("not valid JSON");
    } finally {
      workspace.cleanup();
    }
  });

  it("counts a subagent report in the parent session cost", () => {
    const workspace = createWorkspace();
    try {
      const config = testConfig(workspace.dir);
      const sessions = new SessionStore(config.sessionDir);
      const parent = sessions.create({ workspace: config.workspace, provider: "openai", model: "deepseek-v4.1-flash" });
      parent.append({ type: "assistant_message", blocks: [{ type: "text", text: "parent turn" }], usage: { inputTokens: 100, outputTokens: 20 } });
      parent.append({
        type: "subagent_report",
        subagentId: "s1",
        childSessionId: "c1",
        report: {
          conclusion: "child done",
          artifacts: [],
          needs_parent: [],
          cost: { tokens: 900, tokensByKind: { input: 800, output: 100, cached: 0 }, dollars: 0.00036 },
        },
      });

      const cost = parent.cost(loadPricing(workspace.dir));
      expect(cost.tokensByKind).toEqual({ input: 900, output: 120, cached: 0 });
      expect(cost.tokens).toBe(1020);
      expect(cost.dollars).toBeCloseTo((100 * 0.3 + 20 * 1.2) / 1_000_000 + 0.00036, 12);
    } finally {
      workspace.cleanup();
    }
  });

  it("counts cached tokens in the token total", () => {
    const cost = tokensOf({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 7 });
    expect(cost).toEqual({ tokens: 22, tokensByKind: { input: 10, output: 5, cached: 7 } });
  });
});
