import { ProviderError } from "../errors.js";
import { isModelForbiddenError, modelForbiddenMessage } from "./model-resolver.js";
import {
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_POLICY,
  DEFAULT_TIMEOUT_MS,
  backoffDelayMs,
  explainHttpFailure,
  isRetryableStatus,
  parseRetryAfter,
  type RetryPolicy,
} from "./retry.js";
import { SseDecoder } from "./sse.js";
import type {
  AssistantMessage,
  CompletionRequest,
  CompletionResult,
  ContentBlock,
  Message,
  Provider,
  StopReason,
  Usage,
} from "../types.js";

export interface OpenAIProviderOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  /** Ask the gateway for SSE deltas; false sends one plain request. Default true. */
  stream?: boolean;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}

interface OpenAIToolCall {
  index?: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAIMessage {
  content?: string | Array<{ type?: string; text?: string }>;
  tool_calls?: OpenAIToolCall[];
}

interface OpenAIChoice {
  message?: OpenAIMessage;
  delta?: OpenAIMessage;
  finish_reason?: string;
}

interface OpenAIUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
}

interface OpenAIResponse {
  choices?: OpenAIChoice[];
  usage?: OpenAIUsage;
  error?: { message?: string };
}

/** A stream that broke after some text reached the caller; the text is kept on the error. */
export class ProviderStreamError extends ProviderError {
  constructor(
    message: string,
    readonly partialText: string,
  ) {
    super(message, "provider_stream_broken");
    this.name = "ProviderStreamError";
  }
}

type AttemptOutcome =
  | { ok: true; result: CompletionResult }
  | { ok: false; error: ProviderError; retryable: boolean; retryAfterMs?: number; reason: string; status?: number };

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Adapter for OpenAI's /chat/completions protocol, including compatible gateways. */
export class OpenAIProvider implements Provider {
  readonly id = "openai";
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly retry: RetryPolicy;
  private readonly stream: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: OpenAIProviderOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retry = {
      maxRetries: options.maxRetries ?? DEFAULT_MAX_RETRIES,
      baseDelayMs: options.retryBaseDelayMs ?? DEFAULT_RETRY_POLICY.baseDelayMs,
      maxDelayMs: options.retryMaxDelayMs ?? DEFAULT_RETRY_POLICY.maxDelayMs,
    };
    this.stream = options.stream ?? true;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleepImpl ?? sleep;
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    const maxAttempts = Math.max(1, this.retry.maxRetries + 1);
    let retries = 0;
    for (let attempt = 1; ; attempt += 1) {
      const outcome = this.stream ? await this.attemptStream(request) : await this.attemptJson(request);
      if (outcome.ok) return outcome.result;

      if (!outcome.retryable) throw outcome.error;
      if (attempt >= maxAttempts) throw withAttempts(outcome.error, maxAttempts, retries);
      if (request.signal?.aborted) throw new ProviderError("provider request aborted", "provider_aborted");

      retries += 1;
      const waitMs = outcome.retryAfterMs ?? backoffDelayMs(retries, this.retry);
      request.onRetry?.({
        attempt: retries,
        reason: outcome.reason,
        waitMs,
        ...(outcome.status !== undefined ? { status: outcome.status } : {}),
      });
      await this.sleep(waitMs);
    }
  }

  private buildBody(request: CompletionRequest, stream: boolean): string {
    return JSON.stringify({
      model: this.model,
      messages: request.system
        ? [{ role: "system", content: request.system }, ...request.messages.map(toOpenAIMessage)]
        : request.messages.map(toOpenAIMessage),
      tools: request.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        },
      })),
      tool_choice: "auto",
      ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
    });
  }

  private async attemptJson(request: CompletionRequest): Promise<AttemptOutcome> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal;
    const timeoutError = (): ProviderError =>
      new ProviderError(
        `provider timeout after ${this.timeoutMs}ms — raise HARNESS_TIMEOUT_MS for slower models or check the network`,
        "provider_timeout",
      );

    try {
      const response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
        },
        body: this.buildBody(request, false),
        signal,
      });
      const bodyText = await response.text();
      const rejected = this.rejection(response, bodyText);
      if (rejected) return rejected;
      return parseCompletion(bodyText, this.id, this.model);
    } catch (error) {
      return this.classify(error, timedOut, timeoutError);
    } finally {
      clearTimeout(timer);
    }
  }

  private async attemptStream(request: CompletionRequest): Promise<AttemptOutcome> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal;
    const timeoutError = (): ProviderError =>
      new ProviderError(
        `provider timeout after ${this.timeoutMs}ms — raise HARNESS_TIMEOUT_MS for slower models or check the network`,
        "provider_timeout",
      );
    const assembler = new StreamAssembler();

    try {
      const response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
        },
        body: this.buildBody(request, true),
        signal,
      });

      if (!response.ok) {
        const bodyText = await response.text();
        const rejected = this.rejection(response, bodyText);
        if (rejected) return rejected;
      }

      // A gateway that ignores `stream: true` answers with one JSON body.
      const contentType = response.headers.get("content-type") ?? "";
      if (!response.body || contentType.includes("application/json")) {
        return parseCompletion(await response.text(), this.id, this.model);
      }

      const decoder = new TextDecoder();
      const sse = new SseDecoder();
      const reader = response.body.getReader();
      let raw = "";
      let sawData = false;
      const handle = (payload: string): AttemptOutcome | undefined => {
        if (payload.trim() === "[DONE]") return undefined;
        const chunk = parseChunk(payload);
        if (!chunk) return undefined;
        if (chunk.error?.message) {
          return {
            ok: false,
            error: new ProviderError(chunk.error.message, "provider_error"),
            retryable: false,
            reason: "error payload",
          };
        }
        sawData = true;
        const delta = assembler.apply(chunk);
        if (delta) request.onDelta?.({ type: "text", text: delta });
        return undefined;
      };

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        raw += text;
        for (const payload of sse.push(text)) {
          const failed = handle(payload);
          if (failed) return failed;
        }
      }
      for (const payload of sse.flush()) {
        const failed = handle(payload);
        if (failed) return failed;
      }
      // A gateway that pretends to stream but answers with one JSON object.
      if (!sawData) return parseCompletion(raw, this.id, this.model);
      return { ok: true, result: assembler.result(this.id, this.model) };
    } catch (error) {
      if (error instanceof ProviderError) {
        return { ok: false, error, retryable: false, reason: error.code };
      }
      if (error instanceof Error && error.name === "AbortError") {
        if (timedOut) return { ok: false, error: timeoutError(), retryable: true, reason: "timeout" };
        return {
          ok: false,
          error: new ProviderError("provider request aborted", "provider_aborted"),
          retryable: false,
          reason: "aborted",
        };
      }
      const partial = assembler.text();
      if (partial.length > 0) {
        return {
          ok: false,
          error: new ProviderStreamError(
            `stream broke after ${partial.length} chars (${error instanceof Error ? error.message : String(error)}); kept the received text — retry with --no-stream if it repeats`,
            partial,
          ),
          retryable: false,
          reason: "stream broke",
        };
      }
      return {
        ok: false,
        error: new ProviderError(error instanceof Error ? error.message : String(error), "provider_network"),
        retryable: true,
        reason: "network error",
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Shared classification of a non-2xx response; `undefined` means the body should be parsed. */
  private rejection(response: Response, bodyText: string): AttemptOutcome | undefined {
    if (response.ok) return undefined;
    if (isModelForbiddenError(response.status, bodyText)) {
      return {
        ok: false,
        error: new ProviderError(modelForbiddenMessage(this.model, bodyText), "provider_model_forbidden"),
        retryable: false,
        reason: `HTTP ${response.status}`,
        status: response.status,
      };
    }
    const retryable = isRetryableStatus(response.status);
    const error = new ProviderError(
      retryable
        ? `provider HTTP ${response.status}: ${bodyText.slice(0, 800)}`
        : explainHttpFailure(response.status, bodyText, this.model),
      "provider_http",
    );
    const ms = retryable ? parseRetryAfter(response.headers.get("retry-after")) : undefined;
    return {
      ok: false,
      error,
      retryable,
      reason: `HTTP ${response.status}`,
      status: response.status,
      ...(ms !== undefined ? { retryAfterMs: ms } : {}),
    };
  }

  private classify(error: unknown, timedOut: boolean, timeoutError: () => ProviderError): AttemptOutcome {
    if (error instanceof ProviderError) {
      return { ok: false, error, retryable: false, reason: error.code };
    }
    if (error instanceof Error && error.name === "AbortError") {
      if (timedOut) return { ok: false, error: timeoutError(), retryable: true, reason: "timeout" };
      return {
        ok: false,
        error: new ProviderError("provider request aborted", "provider_aborted"),
        retryable: false,
        reason: "aborted",
      };
    }
    return {
      ok: false,
      error: new ProviderError(error instanceof Error ? error.message : String(error), "provider_network"),
      retryable: true,
      reason: "network error",
    };
  }
}

/** Accumulates SSE deltas into the same shape a non-streaming response would give. */
class StreamAssembler {
  private readonly parts: string[] = [];
  private readonly calls = new Map<number, { id?: string; name?: string; args: string }>();
  private usage: Usage | undefined;
  private finish: string | undefined;

  text(): string {
    return this.parts.join("");
  }

  apply(chunk: OpenAIResponse): string | undefined {
    if (chunk.usage) this.usage = mapUsage(chunk.usage);
    const choice = chunk.choices?.[0];
    if (!choice) return undefined;
    if (choice.finish_reason) this.finish = choice.finish_reason;
    const delta = choice.delta ?? choice.message;
    if (!delta) return undefined;

    let text: string | undefined;
    if (typeof delta.content === "string" && delta.content.length > 0) text = delta.content;
    else if (Array.isArray(delta.content)) {
      const joined = delta.content.map((part) => part.text ?? "").join("");
      if (joined) text = joined;
    }
    if (text) this.parts.push(text);

    for (const fragment of delta.tool_calls ?? []) {
      const index = fragment.index ?? this.calls.size;
      const entry = this.calls.get(index) ?? { args: "" };
      if (fragment.id) entry.id = fragment.id;
      if (fragment.function?.name) entry.name = (entry.name ?? "") + fragment.function.name;
      if (fragment.function?.arguments) entry.args += fragment.function.arguments;
      this.calls.set(index, entry);
    }
    return text;
  }

  result(provider: string, model: string): CompletionResult {
    const content: ContentBlock[] = [];
    const text = this.text();
    if (text.length > 0) content.push({ type: "text", text });
    for (const [, call] of [...this.calls.entries()].sort((a, b) => a[0] - b[0])) {
      if (!call.name) continue;
      content.push({
        type: "tool_call",
        id: call.id ?? `call_${content.length}`,
        name: call.name,
        input: parseArguments(call.args),
      });
    }
    const message: AssistantMessage = { role: "assistant", content };
    return {
      message,
      ...(this.usage ? { usage: this.usage } : {}),
      stopReason: toStopReason(this.finish, content),
      provider,
      model,
    };
  }
}

function parseChunk(payload: string): OpenAIResponse | undefined {
  try {
    const value = JSON.parse(payload) as unknown;
    return typeof value === "object" && value !== null ? (value as OpenAIResponse) : undefined;
  } catch {
    return undefined;
  }
}

function parseCompletion(bodyText: string, provider: string, model: string): AttemptOutcome {
  let body: OpenAIResponse;
  try {
    body = JSON.parse(bodyText) as OpenAIResponse;
  } catch {
    return {
      ok: false,
      error: new ProviderError(`provider returned non-JSON: ${bodyText.slice(0, 300)}`, "provider_decode"),
      retryable: true,
      reason: "non-JSON body",
    };
  }
  if (body.error?.message) {
    return { ok: false, error: new ProviderError(body.error.message, "provider_error"), retryable: false, reason: "error payload" };
  }
  const choice = body.choices?.[0];
  if (!choice) {
    return {
      ok: false,
      error: new ProviderError("provider response has no choices", "provider_decode"),
      retryable: true,
      reason: "no choices",
    };
  }

  const content: ContentBlock[] = [];
  const messageContent = choice.message?.content;
  if (typeof messageContent === "string" && messageContent.length > 0) {
    content.push({ type: "text", text: messageContent });
  } else if (Array.isArray(messageContent)) {
    const joined = messageContent.map((part) => part.text ?? "").join("");
    if (joined) content.push({ type: "text", text: joined });
  }
  for (const call of choice.message?.tool_calls ?? []) {
    const name = call.function?.name;
    if (!name) continue;
    content.push({
      type: "tool_call",
      id: call.id ?? `call_${content.length}`,
      name,
      input: parseArguments(call.function?.arguments),
    });
  }

  const usage = body.usage ? mapUsage(body.usage) : undefined;
  const message: AssistantMessage = { role: "assistant", content };
  return {
    ok: true,
    result: {
      message,
      ...(usage ? { usage } : {}),
      stopReason: toStopReason(choice.finish_reason, content),
      provider,
      model,
    },
  };
}

function mapUsage(usage: OpenAIUsage): Usage {
  return {
    inputTokens: usage.prompt_tokens ?? 0,
    outputTokens: usage.completion_tokens ?? 0,
    cacheReadTokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
  };
}

function withAttempts(error: ProviderError, attempts: number, retries: number): ProviderError {
  const suffix = `gave up after ${attempts} attempt${attempts === 1 ? "" : "s"} (${retries} retr${retries === 1 ? "y" : "ies"})`;
  return new ProviderError(`${error.message} — ${suffix}`, error.code);
}

export function toOpenAIMessage(message: Message): Record<string, unknown> {
  switch (message.role) {
    case "system":
      return { role: "system", content: message.content };
    case "user":
      return { role: "user", content: message.content };
    case "assistant": {
      const text = message.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("");
      const calls = message.content
        .filter((block) => block.type === "tool_call")
        .map((block) => ({
          id: block.id,
          type: "function",
          function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
        }));
      return {
        role: "assistant",
        content: text.length > 0 ? text : null,
        ...(calls.length > 0 ? { tool_calls: calls } : {}),
      };
    }
    case "tool":
      return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
  }
}

function parseArguments(raw: string | undefined): unknown {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return { __raw: raw };
  }
}

function toStopReason(reason: string | undefined, content: ContentBlock[]): StopReason {
  if (reason === "tool_calls" || content.some((block) => block.type === "tool_call")) return "tool_calls";
  if (reason === "length") return "length";
  return "end";
}
