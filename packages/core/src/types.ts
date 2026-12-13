import type { ZodType } from "zod";
import type { SafetyMode } from "./permissions/safety.js";
import type { SandboxBackend } from "./sandbox/types.js";

export type RiskLevel = "low" | "medium" | "high";

export type Capability = "fs.read" | "fs.write" | "process.exec" | "network";

export interface TextBlock {
  type: "text";
  text: string;
}

export interface ToolCallBlock {
  type: "tool_call";
  id: string;
  name: string;
  input: unknown;
}

export type ContentBlock = TextBlock | ToolCallBlock;

export interface SystemMessage {
  role: "system";
  content: string;
}

export interface UserMessage {
  role: "user";
  content: string;
}

export interface AssistantMessage {
  role: "assistant";
  content: ContentBlock[];
}

export interface ToolMessage {
  role: "tool";
  toolCallId: string;
  name: string;
  content: string;
  isError?: boolean;
}

export type Message = SystemMessage | UserMessage | AssistantMessage | ToolMessage;

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface ToolResult {
  content: string;
  isError?: boolean;
  metadata?: Record<string, unknown>;
}

export interface ToolContext {
  workspace: string;
  sessionId: string;
  overflowDir: string;
  signal?: AbortSignal;
  /** Execution backend; bash falls back to restricted-direct when absent. */
  sandbox?: SandboxBackend;
  /** Current safety mode; absent means standard (guards on). */
  safetyMode?: SafetyMode;
}

export interface ToolDefinition<Input = unknown> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: ZodType<Input>;
  readonly risk: RiskLevel;
  readonly capabilities: readonly Capability[];
  readonly idempotent: boolean;
  readonly timeoutMs?: number;
  execute(input: Input, ctx: ToolContext): Promise<ToolResult>;
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type StopReason = "end" | "tool_calls" | "length" | "aborted";

/** One transient provider failure the client is about to retry. */
export interface ProviderRetryInfo {
  /** 1-based retry counter (1 = the first retry after the initial attempt). */
  attempt: number;
  reason: string;
  waitMs: number;
  status?: number;
}

/** Incremental piece of a completion. Only text is forwarded; tool calls are assembled internally. */
export type ProviderDelta = { type: "text"; text: string };

export interface CompletionRequest {
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  signal?: AbortSignal;
  /** Called right before each retry so callers can log it. */
  onRetry?: (info: ProviderRetryInfo) => void;
  /** Called for each streamed text fragment; providers that cannot stream never call it. */
  onDelta?: (delta: ProviderDelta) => void;
}

export interface CompletionResult {
  message: AssistantMessage;
  usage?: Usage;
  stopReason: StopReason;
  provider: string;
  model: string;
}

export interface Provider {
  readonly id: string;
  readonly model: string;
  complete(request: CompletionRequest): Promise<CompletionResult>;
}

export type AgentEvent =
  | { type: "user"; text: string }
  | { type: "assistant"; text: string; streamed?: boolean }
  | { type: "assistant_delta"; text: string }
  | { type: "tool_start"; callId: string; name: string; input: unknown }
  | { type: "tool_end"; callId: string; name: string; ok: boolean; output: string }
  | { type: "permission"; callId: string; tool: string; allowed: boolean; reason: string }
  | { type: "provider_retry"; attempt: number; reason: string; waitMs: number; status?: number }
  | { type: "turn_end"; reason: TurnEndReason };

export type TurnEndReason = "completed" | "max_steps" | "length" | "aborted" | "error";
