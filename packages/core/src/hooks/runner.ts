import type {
  HookAudit,
  HookEventName,
  HookPostContext,
  HookPreContext,
  HookPromptContext,
} from "./types.js";
import type { LoadedHook, HookSettings } from "./loader.js";
import { DEFAULT_HOOK_TIMEOUT_MS } from "./loader.js";

export interface HookRunnerOptions {
  hooks?: LoadedHook[];
  settings?: HookSettings;
  /** Receives every hook audit; the agent writes them into the session log. */
  onAudit?: (audit: HookAudit) => void;
}

export interface PreToolUseResult {
  input: unknown;
  denied?: { hook: string; reason: string };
  audits: HookAudit[];
}

export interface PostToolUseResult {
  content: string;
  isError: boolean;
  audits: HookAudit[];
}

export interface UserPromptResult {
  contexts: string[];
  audits: HookAudit[];
}

/**
 * Runs `.harness/hooks/` modules. Two rules carry the design:
 * - a hook that throws or exceeds its budget blocks the call (fail-closed) unless
 *   `failOpen` is set for that hook or in hooks.json;
 * - every run leaves an audit, so "denied by a hook" is never invisible.
 */
export class HookRunner {
  private readonly hooks: LoadedHook[];
  private readonly settings: HookSettings;
  private readonly onAudit?: (audit: HookAudit) => void;

  constructor(options: HookRunnerOptions = {}) {
    this.hooks = options.hooks ?? [];
    this.settings = options.settings ?? { failOpen: false, timeoutMs: DEFAULT_HOOK_TIMEOUT_MS, disabled: [] };
    if (options.onAudit) this.onAudit = options.onAudit;
  }

  get count(): number {
    return this.hooks.length;
  }

  get empty(): boolean {
    return this.hooks.length === 0;
  }

  async preToolUse(context: HookPreContext): Promise<PreToolUseResult> {
    const audits: HookAudit[] = [];
    let input = context.input;
    for (const hook of this.hooks) {
      if (!hook.events.preToolUse) continue;
      const ran = await this.run(hook, "preToolUse", () => hook.events.preToolUse!({ ...context, input }));
      audits.push(ran.audit);
      if (ran.audit.outcome === "deny") {
        return { input, denied: { hook: hook.name, reason: ran.audit.reason ?? "denied by hook" }, audits };
      }
      if (ran.audit.outcome === "error" || ran.audit.outcome === "timeout") {
        if (this.failOpen(hook)) continue;
        return { input, denied: { hook: hook.name, reason: ran.audit.reason ?? `hook ${ran.audit.outcome}` }, audits };
      }
      const outcome = ran.value as { input?: unknown } | undefined;
      if (outcome && outcome.input !== undefined) input = outcome.input;
    }
    return { input, audits };
  }

  async postToolUse(context: HookPostContext): Promise<PostToolUseResult> {
    const audits: HookAudit[] = [];
    let content = context.content;
    let isError = context.isError;
    for (const hook of this.hooks) {
      if (!hook.events.postToolUse) continue;
      const ran = await this.run(hook, "postToolUse", () =>
        hook.events.postToolUse!({ ...context, content, isError }),
      );
      audits.push(ran.audit);
      if (ran.audit.outcome === "error" || ran.audit.outcome === "timeout") {
        if (this.failOpen(hook)) continue;
        // Fail-closed here means "do not pretend the tool succeeded": the model sees
        // the hook failure and can react, instead of a silent unmodified result.
        return {
          content: `hook ${hook.name} failed: ${ran.audit.reason ?? ran.audit.outcome}`,
          isError: true,
          audits,
        };
      }
      const outcome = ran.value as { content?: unknown; isError?: unknown } | undefined;
      if (outcome && typeof outcome.content === "string") content = outcome.content;
      if (outcome && typeof outcome.isError === "boolean") isError = outcome.isError;
    }
    return { content, isError, audits };
  }

  async userPrompt(context: HookPromptContext): Promise<UserPromptResult> {
    const audits: HookAudit[] = [];
    const contexts: string[] = [];
    for (const hook of this.hooks) {
      if (!hook.events.userPrompt) continue;
      const ran = await this.run(hook, "userPrompt", () => hook.events.userPrompt!(context));
      audits.push(ran.audit);
      if (ran.audit.outcome === "error" || ran.audit.outcome === "timeout") {
        // A prompt hook adds context; it cannot deny the prompt, so a failure is
        // reported and the turn continues (documented as fail-open for this event).
        continue;
      }
      const outcome = ran.value as { context?: unknown } | undefined;
      if (outcome && typeof outcome.context === "string" && outcome.context.trim() !== "") {
        contexts.push(outcome.context);
      }
    }
    return { contexts, audits };
  }

  private failOpen(hook: LoadedHook): boolean {
    return hook.failOpen ?? this.settings.failOpen;
  }

  private async run(
    hook: LoadedHook,
    event: HookEventName,
    invoke: () => unknown,
  ): Promise<{ audit: HookAudit; value?: unknown }> {
    const timeoutMs = hook.timeoutMs ?? this.settings.timeoutMs;
    const started = Date.now();
    let timer: NodeJS.Timeout | undefined;
    try {
      const value = await Promise.race([
        Promise.resolve().then(invoke),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new HookTimeoutError(timeoutMs)), timeoutMs);
          timer.unref?.();
        }),
      ]);
      const audit = this.record(hook, event, "ok", Date.now() - started);
      const outcome = value as { deny?: unknown; reason?: unknown } | undefined;
      if (outcome && outcome.deny === true) {
        const reason = typeof outcome.reason === "string" ? outcome.reason : "denied by hook";
        return { audit: this.record(hook, event, "deny", Date.now() - started, reason, true), value };
      }
      return { audit, value };
    } catch (error) {
      const timedOut = error instanceof HookTimeoutError;
      const reason = error instanceof Error ? error.message : String(error);
      const failOpen = this.failOpen(hook);
      return {
        audit: this.record(hook, event, timedOut ? "timeout" : "error", Date.now() - started, reason, failOpen),
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private record(
    hook: LoadedHook,
    event: HookEventName,
    outcome: HookAudit["outcome"],
    ms: number,
    reason?: string,
    failOpen?: boolean,
  ): HookAudit {
    const audit: HookAudit = {
      hook: hook.name,
      event,
      outcome,
      ms,
      ...(reason !== undefined ? { reason } : {}),
      ...(failOpen !== undefined ? { failOpen } : {}),
    };
    this.onAudit?.(audit);
    return audit;
  }
}

export class HookTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`hook timed out after ${timeoutMs}ms`);
    this.name = "HookTimeoutError";
  }
}
