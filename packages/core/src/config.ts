import { resolve } from "node:path";
import { z } from "zod";

export type ApprovalMode = "ask" | "allow" | "deny";
export type ProviderKind = "openai" | "mock";

export interface HarnessConfig {
  workspace: string;
  provider: ProviderKind;
  model: string;
  baseUrl: string;
  apiKey?: string;
  approvalMode: ApprovalMode;
  maxSteps: number;
  tokenBudget: number;
  toolOutputLimit: number;
  sessionDir: string;
  systemPrompt: string;
}

export const DEFAULT_SYSTEM_PROMPT = [
  "You are harness, a terminal coding agent running on the user's machine.",
  "You work inside one workspace root and never read or write outside it.",
  "Use the provided tools to inspect and change files; prefer read/list/glob before editing.",
  "When you call a tool, wait for its result before claiming what happened.",
  "Answer in the language the user used. Be concise and concrete.",
].join("\n");

const numberFromEnv = (value: string | undefined, fallback: number): number => {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
};

export function loadConfig(
  overrides: Partial<HarnessConfig> = {},
  env: NodeJS.ProcessEnv = process.env,
): HarnessConfig {
  const workspace = resolve(overrides.workspace ?? process.cwd());
  const explicitProvider = overrides.provider ?? (env.HARNESS_PROVIDER as ProviderKind | undefined);
  const apiKey = overrides.apiKey ?? env.OPENAI_API_KEY;
  const provider: ProviderKind =
    explicitProvider === "openai" || explicitProvider === "mock"
      ? explicitProvider
      : apiKey
        ? "openai"
        : "mock";

  const config: HarnessConfig = {
    workspace,
    provider,
    model: overrides.model ?? env.MODEL ?? env.HARNESS_MODEL ?? "gpt-4o-mini",
    baseUrl: overrides.baseUrl ?? env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
    apiKey,
    approvalMode: overrides.approvalMode ?? parseApproval(env.HARNESS_APPROVAL),
    maxSteps: overrides.maxSteps ?? numberFromEnv(env.HARNESS_MAX_STEPS, 24),
    tokenBudget: overrides.tokenBudget ?? numberFromEnv(env.HARNESS_TOKEN_BUDGET, 64_000),
    toolOutputLimit: overrides.toolOutputLimit ?? numberFromEnv(env.HARNESS_TOOL_OUTPUT_LIMIT, 12_000),
    sessionDir:
      overrides.sessionDir ?? env.HARNESS_SESSION_DIR ?? resolve(workspace, ".harness", "sessions"),
    systemPrompt: overrides.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
  };

  return configSchema.parse(config);
}

const configSchema = z.object({
  workspace: z.string().min(1),
  provider: z.enum(["openai", "mock"]),
  model: z.string().min(1),
  baseUrl: z.string().url(),
  apiKey: z.string().optional(),
  approvalMode: z.enum(["ask", "allow", "deny"]),
  maxSteps: z.number().int().min(1).max(200),
  tokenBudget: z.number().int().min(1_000),
  toolOutputLimit: z.number().int().min(500),
  sessionDir: z.string().min(1),
  systemPrompt: z.string().min(1),
});

function parseApproval(value: string | undefined): ApprovalMode {
  return value === "allow" || value === "deny" ? value : "ask";
}
