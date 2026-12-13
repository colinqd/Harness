import { ProviderError } from "../errors.js";
import { isModelForbiddenError, modelForbiddenMessage } from "./model-resolver.js";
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
  fetchImpl?: typeof fetch;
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

/** Adapter for OpenAI's /chat/completions protocol, including compatible gateways. */
export class OpenAIProvider implements Provider {
  readonly id = "openai";
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenAIProviderOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.apiKey = options.apiKey;
    this.model = options.model;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal;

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
          throw new ProviderError(modelForbiddenMessage(this.model, bodyText), "provider_model_forbidden");
        }
        throw new ProviderError(`provider HTTP ${response.status}: ${bodyText.slice(0, 800)}`, "provider_http");
      }

      let body: OpenAIResponse;
      try {
        body = JSON.parse(bodyText) as OpenAIResponse;
      } catch {
        throw new ProviderError(`provider returned non-JSON: ${bodyText.slice(0, 300)}`, "provider_decode");
      }
      if (body.error?.message) throw new ProviderError(body.error.message, "provider_error");

      const choice = body.choices?.[0];
      if (!choice) throw new ProviderError("provider response has no choices", "provider_decode");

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
        message,
        ...(usage ? { usage } : {}),
        stopReason: toStopReason(choice.finish_reason, content),
        provider: this.id,
        model: this.model,
      };
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      if (error instanceof Error && error.name === "AbortError") {
        throw new ProviderError("provider request aborted", "provider_aborted");
      }
      throw new ProviderError(error instanceof Error ? error.message : String(error), "provider_network");
    } finally {
      clearTimeout(timer);
    }
  }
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
