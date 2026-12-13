import type { AgentEvent } from "@harness/core";

export interface RenderOptions {
  out: NodeJS.WritableStream;
  showToolOutput?: boolean;
  showPermission?: boolean;
  showAssistant?: boolean;
}

export function renderEvent(event: AgentEvent, options: RenderOptions): void {
  const { out } = options;
  switch (event.type) {
    case "user":
      return;
    case "assistant_delta":
      if (options.showAssistant === false) return;
      out.write(event.text);
      return;
    case "assistant":
      if (options.showAssistant === false) return;
      if (event.streamed) {
        if (!event.text.endsWith("\n")) out.write("\n");
        return;
      }
      out.write(event.text.endsWith("\n") ? event.text : `${event.text}\n`);
      return;
    case "tool_start":
      out.write(`\n[tool] ${event.name} ${previewJson(event.input, 300)}\n`);
      return;
    case "tool_end": {
      const status = event.ok ? "ok" : "error";
      out.write(`[tool] ${event.name} ${status} (${event.output.length} chars)\n`);
      if (options.showToolOutput) out.write(`${indent(event.output, 2)}\n`);
      return;
    }
    case "permission":
      if (!event.allowed || options.showPermission) {
        out.write(`[permission] ${event.tool} ${event.allowed ? "allowed" : "denied"}: ${event.reason}\n`);
      }
      return;
    case "provider_retry":
      out.write(`[provider] retry ${event.attempt} after ${event.reason}, waiting ${event.waitMs}ms\n`);
      return;
    case "turn_end":
      return;
  }
}

function previewJson(value: unknown, max: number): string {
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function indent(text: string, spaces: number): string {
  const prefix = " ".repeat(spaces);
  return text
    .split("\n")
    .map((line) => `${prefix}${line}`)
    .join("\n");
}
