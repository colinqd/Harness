import type { Message } from "../types.js";

export interface ContextManagerOptions {
  tokenBudget: number;
  keepRecentToolResults?: number;
  elideAboveChars?: number;
}

export interface ContextFit {
  messages: Message[];
  droppedMessages: number;
  elidedToolResults: number;
  estimatedTokens: number;
  summary?: string;
}

const CJK = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff]/;

export function estimateTextTokens(text: string): number {
  let cjk = 0;
  for (const char of text) if (CJK.test(char)) cjk += 1;
  const ascii = Math.max(0, text.length - cjk);
  return cjk + Math.ceil(ascii / 3.5);
}

export function estimateTokens(messages: Message[]): number {
  let total = 0;
  for (const message of messages) {
    total += 4;
    if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "text") total += estimateTextTokens(block.text);
        else total += estimateTextTokens(JSON.stringify(block.input ?? {})) + 8;
      }
    } else {
      total += estimateTextTokens(message.content);
    }
  }
  return total;
}

export class ContextManager {
  private readonly tokenBudget: number;
  private readonly keepRecentToolResults: number;
  private readonly elideAboveChars: number;

  constructor(options: ContextManagerOptions) {
    this.tokenBudget = Math.max(1_000, options.tokenBudget);
    this.keepRecentToolResults = options.keepRecentToolResults ?? 4;
    this.elideAboveChars = options.elideAboveChars ?? 240;
  }

  fit(messages: Message[]): ContextFit {
    let working = [...messages];
    let elided = 0;
    let dropped = 0;
    let summary: string | undefined;

    if (estimateTokens(working) <= this.tokenBudget) {
      return { messages: working, droppedMessages: 0, elidedToolResults: 0, estimatedTokens: estimateTokens(working) };
    }

    const toolIndexes = working
      .map((message, index) => (message.role === "tool" ? index : -1))
      .filter((index) => index >= 0);
    const protectedTools = new Set(toolIndexes.slice(-this.keepRecentToolResults));

    working = working.map((message, index) => {
      if (message.role !== "tool" || protectedTools.has(index)) return message;
      if (message.content.length <= this.elideAboveChars) return message;
      elided += 1;
      return {
        ...message,
        content: `[earlier tool output elided: ${message.content.length} chars; re-run the tool if the content is still needed]`,
      };
    });

    while (estimateTokens(working) > this.tokenBudget && working.length > 1) {
      const next = working.slice(1);
      dropped += 1;
      working = next[0]?.role === "tool" ? next.slice(1) : next;
    }

    if (dropped > 0) summary = `context compacted: ${dropped} earlier messages omitted`;

    const estimate = estimateTokens(working);
    if (estimate > this.tokenBudget && working.length > 0) {
      working = this.clampLastMessage(working, estimate);
    }

    return {
      messages: working,
      droppedMessages: dropped,
      elidedToolResults: elided,
      estimatedTokens: estimateTokens(working),
      ...(summary ? { summary } : {}),
    };
  }

  private clampLastMessage(messages: Message[], estimate: number): Message[] {
    const last = messages[messages.length - 1];
    if (!last) return messages;
    const ratio = this.tokenBudget / Math.max(1, estimate);
    if (last.role === "user" || last.role === "tool") {
      const keep = Math.max(200, Math.floor(last.content.length * ratio));
      return [
        ...messages.slice(0, -1),
        { ...last, content: `${last.content.slice(0, keep)}\n[truncated to fit context budget]` },
      ];
    }
    if (last.role === "assistant") {
      return [
        ...messages.slice(0, -1),
        {
          ...last,
          content: last.content.map((block) =>
            block.type === "text"
              ? { ...block, text: `${block.text.slice(0, Math.max(200, Math.floor(block.text.length * ratio)))}\n[truncated]` }
              : block,
          ),
        },
      ];
    }
    return messages;
  }
}
