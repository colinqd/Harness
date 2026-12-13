import type { HarnessConfig, HookRunner, Provider, Session, ToolDefinition } from "@harness/core";
import { renderEvent } from "./render.js";
import { createAgent } from "./runtime.js";

export interface HeadlessOptions {
  config: HarnessConfig;
  provider: Provider;
  session: Session;
  prompt: string;
  autoApprove: boolean;
  /** MCP tools (and anything else) registered on top of the built-ins. */
  extraTools?: ToolDefinition<Record<string, unknown>>[];
  hooks?: HookRunner;
}

export async function runHeadless(options: HeadlessOptions): Promise<number> {
  const agent = createAgent({
    config: options.config,
    provider: options.provider,
    session: options.session,
    autoApprove: options.autoApprove,
    ...(options.extraTools ? { extraTools: options.extraTools } : {}),
    ...(options.hooks ? { hooks: options.hooks } : {}),
    onEvent: (event) =>
      renderEvent(event, {
        out: process.stderr,
        showToolOutput: true,
        showPermission: true,
        showAssistant: false,
      }),
  });

  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.once("SIGINT", onSigint);
  try {
    const result = await agent.runTurn(options.prompt, { signal: controller.signal });
    if (result.text) process.stdout.write(result.text.endsWith("\n") ? result.text : `${result.text}\n`);
    return result.reason === "completed" ? 0 : 1;
  } finally {
    process.removeListener("SIGINT", onSigint);
  }
}
