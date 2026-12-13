import { describe, expect, it } from "vitest";
import { renderEvent } from "@harness/cli/render";
import type { AgentEvent } from "@harness/core";

function sink(): { stream: NodeJS.WritableStream; text(): string } {
  const chunks: string[] = [];
  const stream = {
    write(chunk: string) {
      chunks.push(String(chunk));
      return true;
    },
  } as unknown as NodeJS.WritableStream;
  return { stream, text: () => chunks.join("") };
}

describe("CLI event rendering", () => {
  it("prints streamed text once and closes the line with the final message", () => {
    const out = sink();
    const events: AgentEvent[] = [
      { type: "assistant_delta", text: "Hel" },
      { type: "assistant_delta", text: "lo" },
      { type: "assistant", text: "Hello", streamed: true },
    ];
    for (const event of events) renderEvent(event, { out: out.stream });
    expect(out.text()).toBe("Hello\n");
  });

  it("prints a whole assistant message when nothing was streamed", () => {
    const out = sink();
    renderEvent({ type: "assistant", text: "Hello" }, { out: out.stream });
    expect(out.text()).toBe("Hello\n");
  });

  it("keeps streaming output silent when the assistant text is hidden", () => {
    const out = sink();
    renderEvent({ type: "assistant_delta", text: "Hello" }, { out: out.stream, showAssistant: false });
    renderEvent({ type: "assistant", text: "Hello", streamed: true }, { out: out.stream, showAssistant: false });
    expect(out.text()).toBe("");
  });

  it("renders retry notices as one line", () => {
    const out = sink();
    renderEvent({ type: "provider_retry", attempt: 2, reason: "HTTP 503", waitMs: 1000, status: 503 }, {
      out: out.stream,
    });
    expect(out.text()).toBe("[provider] retry 2 after HTTP 503, waiting 1000ms\n");
  });
});
