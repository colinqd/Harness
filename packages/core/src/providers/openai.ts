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
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}

interface OpenAIToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAIChoice {
  message?: { content?: string | Array<{ type?: string; text?: string }>; tool_calls?: OpenAIToolCall[] };
  finish_reason?: string;
}

interface OpenAIResponse {
  choices?: OpenAIChoice[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
  error?: { message?: string };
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
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleepImpl ?? sleep;
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    const maxAttempts = Math.max(1, this.retry.maxRetries + 1);
    let retries = 0;
    for (let attempt = 1; ; attempt += 1) {
      const outcome = await this.attempt(request);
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

  private async attempt(request: CompletionRequest): Promise<AttemptOutcome> {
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
        body: JSON.stringify({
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
        }),
        signal,
      });

      const bodyText = await response.text();
      if (!response.ok) {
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
        return {
          ok: false,
          error,
          retryable,
          reason: `HTTP ${response.status}`,
          status: response.status,
          ...(retryable ? retryAfterFrom(response) : {}),
        };
      }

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
        return {
          ok: false,
          error: new ProviderError(body.error.message, "provider_error"),
          retryable: false,
          reason: "error payload",
        };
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

      const usage: Usage | undefined = body.usage
        ? {
            inputTokens: body.usage.prompt_tokens ?? 0,
            outputTokens: body.usage.completion_tokens ?? 0,
            cacheReadTokens: body.usage.prompt_tokens_details?.cached_tokens ?? 0,
          }
        : undefined;

      const message: AssistantMessage = { role: "assistant", content };
      return {
        ok: true,
        result: {
          message,
          ...(usage ? { usage } : {}),
          stopReason: toStopReason(choice.finish_reason, content),
          provider: this.id,
          model: this.model,
        },
      };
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
}

function retryAfterFrom(response: Response): { retryAfterMs?: number } {
  const value = response.headers.get("retry-after");
  const ms = parseRetryAfter(value);
  return ms !== undefined ? { retryAfterMs: ms } : {};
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
