import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { tokensOf, type CostInfo, type TokensByKind } from "./cost.js";
import type { Usage } from "./types.js";

/** Prices are US dollars per **million** tokens, matching how gateways publish them. */
export interface ModelPrice {
  input: number;
  output: number;
  cached: number;
}

/** `.harness/pricing.json`, relative to the workspace root. */
export const PRICING_PATH = [".harness", "pricing.json"] as const;
export const PRICING_FILE = PRICING_PATH.join("/");

const DEEPSEEK_V41_FLASH: ModelPrice = { input: 0.3, output: 1.2, cached: 0.006 };

/**
 * Gateways expose the same model under several ids (bare name, vendor-prefixed,
 * sometimes with a version suffix). Both known spellings ship here so a real run
 * is priced without any extra configuration.
 */
export const BUILTIN_PRICING: Record<string, ModelPrice> = {
  "deepseek-v4.1-flash": DEEPSEEK_V41_FLASH,
  "deepseek-ai/deepseek-v4.1-flash": DEEPSEEK_V41_FLASH,
};

const priceEntrySchema = z.object({
  input: z.number().min(0),
  output: z.number().min(0),
  cached: z.number().min(0).default(0),
});

const pricingFileSchema = z.object({
  models: z.record(z.string(), priceEntrySchema),
  /** Price applied to models that have no entry of their own. */
  fallback: priceEntrySchema.optional(),
  /** Extra ids that should be priced like an existing model id. */
  aliases: z.record(z.string(), z.string()).optional(),
});

export interface PriceTable {
  source: "builtin" | "file";
  models: Record<string, ModelPrice>;
  /** Applied to models with no entry (file tables only); the builtin table has no catch-all. */
  fallback?: ModelPrice;
  /** Present when the file existed but could not be used; the table then came from the builtin. */
  warning?: string;
  priceFor(model: string): ModelPrice | undefined;
}

export function loadPricing(workspace: string): PriceTable {
  const file = join(workspace, ...PRICING_PATH);
  if (!existsSync(file)) return createTable("builtin", { ...BUILTIN_PRICING });
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return createTable("builtin", { ...BUILTIN_PRICING }, `${PRICING_FILE} is not valid JSON (${message(error)}); using builtin prices`);
  }
  const parsed = pricingFileSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ");
    return createTable("builtin", { ...BUILTIN_PRICING }, `${PRICING_FILE} is invalid (${issues}); using builtin prices`);
  }
  const models: Record<string, ModelPrice> = { ...parsed.data.models };
  // An alias points at a model id, resolved against the file first and the builtin
  // table second, so a bare alias can reuse a price that ships with harness.
  for (const [alias, target] of Object.entries(parsed.data.aliases ?? {})) {
    const price = models[target] ?? BUILTIN_PRICING[target];
    if (price) models[alias] = price;
  }
  return createTable("file", models, undefined, parsed.data.fallback);
}

function createTable(
  source: "builtin" | "file",
  models: Record<string, ModelPrice>,
  warning?: string,
  fallback?: ModelPrice,
): PriceTable {
  return {
    source,
    models,
    ...(warning ? { warning } : {}),
    ...(fallback ? { fallback } : {}),
    priceFor: (model: string) => models[model] ?? fallback,
  };
}

export function dollarsFor(tokens: TokensByKind, price: ModelPrice): number {
  return (tokens.input * price.input + tokens.output * price.output + tokens.cached * price.cached) / 1_000_000;
}

/** Tokens plus dollars when the model has a price; `dollars` stays absent otherwise. */
export function costOf(usage: Usage | undefined, model: string, pricing: PriceTable): CostInfo {
  const cost = tokensOf(usage);
  const price = pricing.priceFor(model);
  return price ? { ...cost, dollars: dollarsFor(cost.tokensByKind, price) } : cost;
}

/** Add dollars to an existing token count when the model is priced. */
export function withPrice(cost: CostInfo, model: string, pricing: PriceTable): CostInfo {
  const price = pricing.priceFor(model);
  return price ? { ...cost, dollars: dollarsFor(cost.tokensByKind, price) } : cost;
}

/** `$0.3 in / $1.2 out / $0.006 cached per Mtok`, trimmed of trailing zeros. */
export function formatPrice(price: ModelPrice): string {
  return `$${trim(price.input)} in / $${trim(price.output)} out / $${trim(price.cached)} cached per Mtok`;
}

function trim(value: number): string {
  return String(Number(value.toFixed(6)));
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
