import { z } from "zod";
import type { Usage } from "./types.js";

/** Tokens split the way providers bill them. */
export interface TokensByKind {
  input: number;
  output: number;
  cached: number;
}

/**
 * What one thread, subagent or automation run cost.
 *
 * `dollars` is absent when the model has no price entry — a missing price must
 * read as "unknown", never as 0, because 0 looks like "free" and hides spend.
 */
export interface CostInfo {
  tokens: number;
  tokensByKind: TokensByKind;
  dollars?: number;
}

export const EMPTY_COST: CostInfo = { tokens: 0, tokensByKind: { input: 0, output: 0, cached: 0 } };

const costBodySchema = z.object({
  tokens: z.number().int().min(0).default(0),
  tokensByKind: z
    .object({
      input: z.number().int().min(0).default(0),
      output: z.number().int().min(0).default(0),
      cached: z.number().int().min(0).default(0),
    })
    .default({ input: 0, output: 0, cached: 0 }),
  dollars: z.number().min(0).optional(),
});

/** Accepts the pre-`tokens` shape (`inputTokens`/`outputTokens`) found in older logs. */
export const costSchema = z.preprocess((value) => {
  if (typeof value !== "object" || value === null) return value;
  const record = value as Record<string, unknown>;
  if (record.tokens !== undefined || record.tokensByKind !== undefined) return record;
  if (record.inputTokens === undefined && record.outputTokens === undefined) return record;
  const input = Number(record.inputTokens ?? 0);
  const output = Number(record.outputTokens ?? 0);
  return {
    tokens: input + output,
    tokensByKind: { input, output, cached: 0 },
    ...(typeof record.dollars === "number" ? { dollars: record.dollars } : {}),
  };
}, costBodySchema);

export function tokensOf(usage: Usage | undefined): CostInfo {
  const input = usage?.inputTokens ?? 0;
  const output = usage?.outputTokens ?? 0;
  const cached = usage?.cacheReadTokens ?? 0;
  return { tokens: input + output + cached, tokensByKind: { input, output, cached } };
}

export function addCost(left: CostInfo | undefined, right: CostInfo | undefined): CostInfo {
  if (!left) return right ?? EMPTY_COST;
  if (!right) return left;
  const dollars = left.dollars !== undefined && right.dollars !== undefined ? left.dollars + right.dollars : undefined;
  return {
    tokens: left.tokens + right.tokens,
    tokensByKind: {
      input: left.tokensByKind.input + right.tokensByKind.input,
      output: left.tokensByKind.output + right.tokensByKind.output,
      cached: left.tokensByKind.cached + right.tokensByKind.cached,
    },
    // Summing a priced and an unpriced cost would report a too-small number, so the
    // total stays unknown unless every part has a price.
    ...(dollars !== undefined ? { dollars } : {}),
  };
}

export function sumCosts(costs: Array<CostInfo | undefined>): CostInfo {
  let total: CostInfo | undefined;
  for (const cost of costs) {
    if (!cost) continue;
    total = total ? addCost(total, cost) : cost;
  }
  return total ?? EMPTY_COST;
}

/** `$0.0004`-style; tiny non-zero amounts never print as 0. */
export function formatDollars(dollars: number): string {
  if (dollars === 0) return "$0";
  if (dollars < 0.0001) return "<$0.0001";
  if (dollars < 1) return `$${dollars.toFixed(4)}`;
  return `$${dollars.toFixed(2)}`;
}

/** One line for the CLI: `1234 tok (in 1000 / out 234 / cached 0) · $0.0004` or `· unknown`. */
export function formatCost(cost: CostInfo | undefined): string {
  const value = cost ?? EMPTY_COST;
  const tokens = `${value.tokens} tok (in ${value.tokensByKind.input} / out ${value.tokensByKind.output} / cached ${value.tokensByKind.cached})`;
  return `${tokens} · ${value.dollars !== undefined ? formatDollars(value.dollars) : "unknown"}`;
}
