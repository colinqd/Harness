import type {
  AssistantMessage,
  CompletionRequest,
  CompletionResult,
  ContentBlock,
  Provider,
  StopReason,
  Usage,
} from "../types.js";

export interface MockTurn {
  message: AssistantMessage;
  usage?: Usage;
  stopReason?: StopReason;
}

export interface MockProviderOptions {
  turns?: MockTurn[];
  model?: string;
}

/** Deterministic provider for tests and for running the demo without an API key. */
export class MockProvider implements Provider {
  readonly id = "mock";
  readonly model: string;
  readonly requests: CompletionRequest[] = [];
  private readonly queue: MockTurn[];
  private counter = 0;

  constructor(options: MockProviderOptions = {}) {
    this.queue = [...(options.turns ?? [])];
    this.model = options.model ?? "mock-1";
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    this.requests.push(request);
    const scripted = this.queue.shift();
    if (scripted) {
      return {
        message: scripted.message,
        usage: scripted.usage ?? this.usage(request, scripted.message),
        stopReason: scripted.stopReason ?? (hasToolCalls(scripted.message) ? "tool_calls" : "end"),
        provider: this.id,
        model: this.model,
      };
    }
    const message = this.heuristic(request);
    return {
      message,
      usage: this.usage(request, message),
      stopReason: hasToolCalls(message) ? "tool_calls" : "end",
      provider: this.id,
      model: this.model,
    };
  }

  private heuristic(request: CompletionRequest): AssistantMessage {
    const last = request.messages.at(-1);
    if (!last) return text("hi");

    if (last.role === "tool") {
      const preview = last.content.length > 1_200 ? `${last.content.slice(0, 1_200)}\n...` : last.content;
      return text(`mock provider: ${last.name} returned\n\n${preview}`);
    }

    if (last.role !== "user") return text("mock provider: waiting for a user message");

    const input = last.content.trim();
    if (/^say hi\b/i.test(input) || /\bsay hi\b/i.test(input)) return text("hi");
    if (/^read\s+(.+)$/i.test(input)) {
      const path = input.replace(/^read\s+/i, "").trim();
      return this.toolCall("read", { path });
    }
    if (/^(list|ls)(?:\s+(.+))?$/i.test(input)) {
      const match = input.match(/^(?:list|ls)(?:\s+(.+))?$/i)!;
      return this.toolCall("list", { path: match[2]?.trim() || "." });
    }
    if (/^glob\s+(.+)$/i.test(input)) {
      const match = input.match(/^glob\s+(.+)$/i)!;
      return this.toolCall("glob", { pattern: match[1]!.trim() });
    }
    // A plugin tool is only reachable if the mock can name it: this keeps a fresh
    // `.harness/plugins` skeleton verifiable offline, without a key.
    const wordCount = request.tools?.find((tool) => tool.name.endsWith("__word_count"));
    if (wordCount) {
      const match = input.match(/^(?:word count(?: of)?|count (?:the )?words in)\s+(.+)$/i);
      if (match) return this.toolCall(wordCount.name, { path: match[1]!.trim() });
    }
    if (/^bash\s+(.+)$/i.test(input)) {
      const match = input.match(/^bash\s+(.+)$/i)!;
      return this.toolCall("bash", { command: match[1]!.trim() });
    }
    return text(`mock provider received: ${input}\n(no OPENAI_API_KEY configured; this reply is local)`);
  }

  private toolCall(name: string, input: Record<string, unknown>): AssistantMessage {
    this.counter += 1;
    return {
      role: "assistant",
      content: [{ type: "tool_call", id: `mock-${this.counter}-${Date.now().toString(36)}`, name, input }],
    };
  }

  private usage(request: CompletionRequest, message: AssistantMessage): Usage {
    const inputChars = request.messages.reduce((sum, item) => sum + JSON.stringify(item).length, 0);
    const outputChars = JSON.stringify(message).length;
    return { inputTokens: Math.ceil(inputChars / 4), outputTokens: Math.ceil(outputChars / 4) };
  }
}

function hasToolCalls(message: AssistantMessage): boolean {
  return message.content.some((block) => block.type === "tool_call");
}

function text(value: string): AssistantMessage {
  const block: ContentBlock = { type: "text", text: value };
  return { role: "assistant", content: [block] };
}
