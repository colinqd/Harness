import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { HarnessError } from "./errors.js";
import { WORKSPACE_CONVENTIONS } from "./thread/conventions.js";
import {
  isApprovalPolicy,
  parseApprovalPolicy,
  type ApprovalPolicy,
  type ApprovalPolicySource,
} from "./permissions/approval.js";
import {
  isSafetyMode,
  parseSafetyMode,
  type SafetyMode,
  type SafetyModeSource,
} from "./permissions/safety.js";

export type ApprovalMode = "ask" | "allow" | "deny";
export type ProviderKind = "openai" | "mock";

export interface HarnessConfig {
  workspace: string;
  provider: ProviderKind;
  model: string;
  baseUrl: string;
  apiKey?: string;
  /** @deprecated Legacy approval switch. The CLI policy is driven by safety.mode. */
  approvalMode: ApprovalMode;
  /** Who answers ask-level verdicts: a person (interactive) or the run itself. */
  approvalPolicy: ApprovalPolicy;
  /** Command prefixes a person wrote down as runnable unattended (see allowed-commands). */
  allowedCommands: string[];
  /** Tool names a person wrote down as usable unattended (see allowed-tools). */
  allowedTools: string[];
  /** Glob list of paths a branch may touch; the gate refuses anything else. Empty = no check. */
  allowedPaths: string[];
  /** Let a branch carry repository-root scratch files. Default false (the gate refuses them). */
  allowRootScratchFiles: boolean;
  approvalPolicySource: ApprovalPolicySource;
  safety: {
    mode: SafetyMode;
    source: SafetyModeSource;
  };
  maxSteps: number;
  tokenBudget: number;
  /** Per-request provider timeout; HARNESS_TIMEOUT_MS overrides the 120s default. */
  timeoutMs: number;
  /** Stream provider deltas to the UI; HARNESS_STREAM=0 or --no-stream turns it off. */
  stream: boolean;
  toolOutputLimit: number;
  sessionDir: string;
  systemPrompt: string;
}

export type ConfigOverrides = Partial<Omit<HarnessConfig, "safety">> & {
  safety?: Partial<HarnessConfig["safety"]>;
};

export const CONFIG_FILENAME = "harness.config.json";
/** Preferred location; the root file stays supported for older checkouts. */
export const CONFIG_PATH = [".harness", "config.json"] as const;
export const CONFIG_DISPLAY = CONFIG_PATH.join("/");

export const DEFAULT_SYSTEM_PROMPT = [
  "You are harness, a terminal coding agent running on the user's machine.",
  "You work inside one workspace root and never read or write outside it.",
  "Use the provided tools to inspect and change files; prefer read/list/glob before editing.",
  "When you call a tool, wait for its result before claiming what happened.",
  "Answer in the language the user used. Be concise and concrete.",
  ...WORKSPACE_CONVENTIONS,
].join("\n");

const numberFromEnv = (value: string | undefined, fallback: number): number => {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
};

const safetyModeSchema = z.enum(["strict", "standard", "permissive", "off"]);

const workspaceConfigSchema = z
  .object({
    safety: z
      .object({
        mode: safetyModeSchema,
      })
      .optional(),
    approvalPolicy: z.enum(["interactive", "auto-read", "auto"]).optional(),
    allowedCommands: z.array(z.string().trim().min(1)).optional(),
    allowedTools: z.array(z.string().trim().min(1)).optional(),
    allowedPaths: z.array(z.string().trim().min(1)).optional(),
    allowRootScratchFiles: z.boolean().optional(),
  })
  .passthrough();

export function loadConfig(
  overrides: ConfigOverrides = {},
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

  const fileMode = readWorkspaceSafetyMode(workspace);
  const envModeRaw = env.HARNESS_SAFETY?.trim();
  const envMode = envModeRaw ? parseSafetyMode(envModeRaw) : undefined;
  const overrideMode = overrides.safety?.mode;
  if (overrideMode !== undefined && !isSafetyMode(overrideMode)) {
    throw new HarnessError(`invalid safety mode: ${String(overrideMode)}`, "config_invalid");
  }

  const legacyApproval =
    overrides.approvalMode !== undefined
      ? overrides.approvalMode
      : env.HARNESS_APPROVAL !== undefined
        ? parseApproval(env.HARNESS_APPROVAL)
        : undefined;
  const legacyMode = legacyApproval !== undefined ? approvalToSafety(legacyApproval) : undefined;

  const safetyMode: SafetyMode = overrideMode ?? envMode ?? fileMode ?? legacyMode ?? "standard";
  const safetySource: SafetyModeSource =
    overrides.safety?.source ??
    (overrideMode !== undefined
      ? "cli"
      : envMode !== undefined
        ? "env"
        : fileMode !== undefined
          ? "config"
          : legacyMode !== undefined
            ? env.HARNESS_APPROVAL !== undefined
              ? "env"
              : "cli"
            : "default");

  // CLI flag > HARNESS_APPROVAL (policy words only; ask/allow/deny stay legacy) >
  // .harness/config.json > interactive.
  const envPolicyRaw = env.HARNESS_APPROVAL?.trim();
  const envPolicy = envPolicyRaw && isApprovalPolicy(envPolicyRaw.toLowerCase()) ? parseApprovalPolicy(envPolicyRaw) : undefined;
  const filePolicy = readWorkspaceApprovalPolicy(workspace);
  const allowedCommands = overrides.allowedCommands ?? readWorkspaceAllowedCommands(workspace);
  const allowedTools = overrides.allowedTools ?? readWorkspaceAllowedTools(workspace);
  const allowedPaths = overrides.allowedPaths ?? readWorkspaceAllowedPaths(workspace);
  const allowRootScratchFiles = overrides.allowRootScratchFiles ?? readWorkspaceAllowRootScratchFiles(workspace) ?? false;
  const approvalPolicy: ApprovalPolicy = overrides.approvalPolicy ?? envPolicy ?? filePolicy ?? "interactive";
  const approvalPolicySource: ApprovalPolicySource =
    overrides.approvalPolicy !== undefined
      ? "cli"
      : envPolicy !== undefined
        ? "env"
        : filePolicy !== undefined
          ? "config"
          : "default";

  const config: HarnessConfig = {
    workspace,
    provider,
    model: overrides.model ?? env.MODEL ?? env.HARNESS_MODEL ?? "gpt-4o-mini",
    baseUrl: overrides.baseUrl ?? env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
    apiKey,
    approvalMode: overrides.approvalMode ?? parseApproval(env.HARNESS_APPROVAL),
    approvalPolicy,
    approvalPolicySource,
    allowedCommands,
    allowedTools,
    allowedPaths,
    allowRootScratchFiles,
    safety: {
      mode: safetyMode,
      source: safetySource,
    },
    maxSteps: overrides.maxSteps ?? numberFromEnv(env.HARNESS_MAX_STEPS, 24),
    tokenBudget: overrides.tokenBudget ?? numberFromEnv(env.HARNESS_TOKEN_BUDGET, 64_000),
    timeoutMs: overrides.timeoutMs ?? numberFromEnv(env.HARNESS_TIMEOUT_MS, 120_000),
    stream: overrides.stream ?? env.HARNESS_STREAM !== "0",
    toolOutputLimit: overrides.toolOutputLimit ?? numberFromEnv(env.HARNESS_TOOL_OUTPUT_LIMIT, 12_000),
    sessionDir:
      overrides.sessionDir ?? env.HARNESS_SESSION_DIR ?? resolve(workspace, ".harness", "sessions"),
    systemPrompt: overrides.systemPrompt ?? DEFAULT_SYSTEM_PROMPT,
  };

  return configSchema.parse(config);
}

function readWorkspaceSafetyMode(workspace: string): SafetyMode | undefined {
  const preferred = join(workspace, ...CONFIG_PATH);
  const legacy = join(workspace, CONFIG_FILENAME);
  const file = existsSync(preferred) ? preferred : existsSync(legacy) ? legacy : undefined;
  if (file === undefined) return undefined;
  const label = file === preferred ? CONFIG_DISPLAY : CONFIG_FILENAME;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new HarnessError(
      `invalid ${label}: ${error instanceof Error ? error.message : String(error)}`,
      "config_invalid",
    );
  }
  const parsed = workspaceConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new HarnessError(
      `invalid ${label}: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`,
      "config_invalid",
    );
  }
  return parsed.data.safety?.mode;
}

function readWorkspaceApprovalPolicy(workspace: string): ApprovalPolicy | undefined {
  const preferred = join(workspace, ...CONFIG_PATH);
  const legacy = join(workspace, CONFIG_FILENAME);
  const file = existsSync(preferred) ? preferred : existsSync(legacy) ? legacy : undefined;
  if (file === undefined) return undefined;
  try {
    const parsed = workspaceConfigSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return parsed.success ? parsed.data.approvalPolicy : undefined;
  } catch {
    // A broken config file is reported by readWorkspaceSafetyMode with the file name;
    // this reader only needs the one optional field.
    return undefined;
  }
}

/** The workspace config file: the preferred path, then the legacy root file. */
function configFileFor(workspace: string): string | undefined {
  const preferred = join(workspace, ...CONFIG_PATH);
  const legacy = join(workspace, CONFIG_FILENAME);
  return existsSync(preferred) ? preferred : existsSync(legacy) ? legacy : undefined;
}

function readWorkspaceAllowedCommands(workspace: string): string[] {
  const file = configFileFor(workspace);
  if (file === undefined) return [];
  try {
    const parsed = workspaceConfigSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return parsed.success ? (parsed.data.allowedCommands ?? []) : [];
  } catch {
    return [];
  }
}

function readWorkspaceAllowRootScratchFiles(workspace: string): boolean | undefined {
  const file = configFileFor(workspace);
  if (file === undefined) return undefined;
  try {
    const parsed = workspaceConfigSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return parsed.success ? parsed.data.allowRootScratchFiles : undefined;
  } catch {
    return undefined;
  }
}

function readWorkspaceAllowedPaths(workspace: string): string[] {
  const file = configFileFor(workspace);
  if (file === undefined) return [];
  try {
    const parsed = workspaceConfigSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return parsed.success ? (parsed.data.allowedPaths ?? []) : [];
  } catch {
    return [];
  }
}

function readWorkspaceAllowedTools(workspace: string): string[] {
  const file = configFileFor(workspace);
  if (file === undefined) return [];
  try {
    const parsed = workspaceConfigSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return parsed.success ? (parsed.data.allowedTools ?? []) : [];
  } catch {
    return [];
  }
}

function approvalToSafety(mode: ApprovalMode): SafetyMode {
  if (mode === "allow") return "permissive";
  if (mode === "deny") return "strict";
  return "standard";
}

const configSchema = z.object({
  workspace: z.string().min(1),
  provider: z.enum(["openai", "mock"]),
  model: z.string().min(1),
  baseUrl: z.string().url(),
  apiKey: z.string().optional(),
  approvalMode: z.enum(["ask", "allow", "deny"]),
  approvalPolicy: z.enum(["interactive", "auto-read", "auto"]),
  approvalPolicySource: z.enum(["cli", "env", "config", "default"]),
  allowedCommands: z.array(z.string().min(1)),
  allowedTools: z.array(z.string().min(1)),
  allowedPaths: z.array(z.string().min(1)),
  allowRootScratchFiles: z.boolean(),
  safety: z.object({
    mode: safetyModeSchema,
    source: z.enum(["cli", "env", "config", "resume", "interactive", "default"]),
  }),
  maxSteps: z.number().int().min(1).max(200),
  tokenBudget: z.number().int().min(1_000),
  timeoutMs: z.number().int().min(500),
  stream: z.boolean(),
  toolOutputLimit: z.number().int().min(500),
  sessionDir: z.string().min(1),
  systemPrompt: z.string().min(1),
});

function parseApproval(value: string | undefined): ApprovalMode {
  return value === "allow" || value === "deny" ? value : "ask";
}
