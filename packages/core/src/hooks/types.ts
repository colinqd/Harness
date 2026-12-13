export type HookEventName = "preToolUse" | "postToolUse" | "userPrompt";

export interface HookPreContext {
  tool: string;
  input: unknown;
  workspace: string;
  sessionId: string;
}

export interface HookPostContext {
  tool: string;
  input: unknown;
  content: string;
  isError: boolean;
  workspace: string;
  sessionId: string;
}

export interface HookPromptContext {
  prompt: string;
  workspace: string;
  sessionId: string;
}

/** Returning `{ deny: true, reason }` stops the call; `{ input }` rewrites the arguments. */
export interface PreToolUseOutcome {
  deny?: boolean;
  reason?: string;
  input?: unknown;
}

export interface PostToolUseOutcome {
  content?: string;
  isError?: boolean;
}

export interface UserPromptOutcome {
  context?: string;
}

export interface HookEvents {
  preToolUse?: (context: HookPreContext) => PreToolUseOutcome | void | Promise<PreToolUseOutcome | void>;
  postToolUse?: (context: HookPostContext) => PostToolUseOutcome | void | Promise<PostToolUseOutcome | void>;
  userPrompt?: (context: HookPromptContext) => UserPromptOutcome | void | Promise<UserPromptOutcome | void>;
}

/** What `.harness/hooks/<name>.mjs` exports. */
export interface HookModule {
  name: string;
  events: HookEvents;
  /** Per-hook overrides for the defaults in `.harness/hooks.json`. */
  timeoutMs?: number;
  failOpen?: boolean;
}

export type HookOutcome = "ok" | "deny" | "error" | "timeout";

export interface HookAudit {
  hook: string;
  event: HookEventName;
  outcome: HookOutcome;
  ms: number;
  reason?: string;
  failOpen?: boolean;
}
