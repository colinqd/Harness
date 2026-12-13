import { createInterface } from "node:readline/promises";
import {
  SAFETY_MODES,
  VERSION,
  isSafetyMode,
  type AgentEvent,
  type ApprovalHandler,
  type HarnessConfig,
  type Provider,
  type Session,
  type SessionStore,
  type HookRunner,
  type ToolDefinition,
} from "@harness/core";
import { renderEvent } from "./render.js";
import { createAgent, describeTools } from "./runtime.js";
import { printSafetyBanner } from "./safety.js";

const APPROVAL_TIMEOUT_MS = 60_000;

export interface ReplOptions {
  config: HarnessConfig;
  provider: Provider;
  session: Session;
  store: SessionStore;
  autoApprove: boolean;
  /** MCP tools (and anything else) registered on top of the built-ins. */
  extraTools?: ToolDefinition<Record<string, unknown>>[];
  hooks?: HookRunner;
}

export async function runRepl(options: ReplOptions): Promise<number> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdout.isTTY });
  let session = options.session;
  let config = options.config;
  let autoApprove = options.autoApprove;
  let active: AbortController | undefined;
  let approvalPending = false;
  let closed = false;

  const iterator = process.stdin.isTTY ? undefined : rl[Symbol.asyncIterator]();
  const ask = async (query: string): Promise<string> => {
    if (process.stdin.isTTY) return rl.question(query);
    process.stdout.write(query);
    const next = await iterator!.next();
    return next.done ? "/exit" : String(next.value);
  };

  const approval: ApprovalHandler = async (request, verdict) => {
    if (autoApprove) return true;
    const input = JSON.stringify(request.input ?? {}).slice(0, 800);
    const query = `\n[approval] ${request.tool.name} ${input}\n  risk: ${request.tool.risk} | ${verdict.reason}\n  allow? [y/N] `;
    approvalPending = true;
    try {
      if (!process.stdin.isTTY) return /^y(es)?$/i.test((await ask(query)).trim());
      const answer = await new Promise<string>((resolve) => {
        const timer = setTimeout(() => {
          process.stderr.write("\n[approval] timed out after 60s; denied\n");
          rl.write("n\n");
          resolve("n");
        }, APPROVAL_TIMEOUT_MS);
        ask(query).then(
          (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          () => {
            clearTimeout(timer);
            resolve("n");
          },
        );
      });
      return /^y(es)?$/i.test(answer.trim());
    } finally {
      approvalPending = false;
    }
  };

  const buildAgent = (onEvent: (event: AgentEvent) => void) =>
    createAgent({
      config,
      ...(options.extraTools ? { extraTools: options.extraTools } : {}),
      ...(options.hooks ? { hooks: options.hooks } : {}),
      provider: options.provider,
      session,
      approval,
      onEvent,
    });

  let agent = buildAgent((event) => renderEvent(event, { out: process.stdout, showToolOutput: true }));

  rl.on("SIGINT", () => {
    if (active) {
      active.abort();
      if (approvalPending && process.stdin.isTTY) rl.write("n\n");
      process.stdout.write("\n[interrupted]\n");
      return;
    }
    closed = true;
    rl.close();
  });

  rl.on("close", () => {
    closed = true;
  });

  process.stdout.write(
    [
      `harness ${VERSION} | M0`,
      `session  ${session.id}`,
      `provider ${options.provider.id} (${options.provider.model})`,
      `workspace ${config.workspace}`,
      `safety   ${config.safety.mode}`,
      `log      ${session.path}`,
      "type /help for commands, /exit to leave",
      "",
    ].join("\n"),
  );

  while (!closed) {
    let line: string;
    try {
      line = await ask("› ");
    } catch {
      break;
    }
    const input = line.trim();
    if (input === "") continue;
    if (input.startsWith("/")) {
      const action = input.split(/\s+/)[0]?.toLowerCase();
      if (action === "/exit" || action === "/quit") break;
      if (action === "/help") {
        process.stdout.write(
          [
            "/help            显示帮助",
            "/session         当前会话 id、日志路径、事件数、token 用量",
            "/history         最近 12 条消息的角色与预览",
            "/tools           列出内置工具、风险等级、说明",
            "/safety [mode]   查看或切换安全模式（strict|standard|permissive|off）",
            "/approve on|off  开启/关闭自动批准（默认关闭）",
            "/new             新建会话",
            "/exit            退出",
            "",
          ].join("\n"),
        );
        continue;
      }
      if (action === "/session") {
        const usage = session.usage();
        process.stdout.write(
          `session ${session.id}\nlog     ${session.path}\nevents  ${session.events.length}\ntokens  in ${usage.inputTokens} / out ${usage.outputTokens}\n`,
        );
        continue;
      }
      if (action === "/history") {
        const messages = session.messages().slice(-12);
        const lines = messages.map((message) => {
          if (message.role === "tool") {
            return `  tool    ${message.name}: ${message.content.replace(/\s+/g, " ").slice(0, 100)}`;
          }
          if (message.role === "assistant") {
            const text = message.content
              .map((block) => (block.type === "text" ? block.text : `[tool_call ${block.name}]`))
              .join(" ");
            return `  assistant ${text.replace(/\s+/g, " ").slice(0, 100)}`;
          }
          return `  ${message.role.padEnd(8)} ${message.content.replace(/\s+/g, " ").slice(0, 100)}`;
        });
        process.stdout.write(`${lines.length > 0 ? lines.join("\n") : "  (empty)"}\n`);
        continue;
      }
      if (action === "/tools") {
        process.stdout.write(`${describeTools()}\n`);
        continue;
      }
      if (action === "/safety") {
        const value = input.split(/\s+/)[1]?.toLowerCase();
        if (value === undefined) {
          process.stdout.write(`safety ${config.safety.mode}\nmodes  ${SAFETY_MODES.join(" | ")}\n`);
          continue;
        }
        if (!isSafetyMode(value)) {
          process.stdout.write(`unknown safety mode: ${value} (expected ${SAFETY_MODES.join("|")})\n`);
          continue;
        }
        const from = config.safety.mode;
        if (value === from) {
          process.stdout.write(`safety mode already ${from}\n`);
          continue;
        }
        session.append({ type: "safety_mode_changed", from, to: value, source: "interactive" });
        config = { ...config, safety: { mode: value, source: "interactive" } };
        agent = buildAgent((event) => renderEvent(event, { out: process.stdout, showToolOutput: true }));
        process.stdout.write(`safety mode: ${from} -> ${value}\n`);
        printSafetyBanner(value);
        continue;
      }
      if (action === "/approve") {
        const value = input.split(/\s+/)[1]?.toLowerCase();
        if (value === "on" || value === "off") autoApprove = value === "on";
        process.stdout.write(`auto-approve: ${autoApprove ? "on" : "off"}\n`);
        continue;
      }
      if (action === "/new") {
        session = options.store.create({
          workspace: config.workspace,
          provider: options.provider.id,
          model: options.provider.model,
          safetyMode: config.safety.mode,
          safetySource: config.safety.source,
        });
        agent = buildAgent((event) => renderEvent(event, { out: process.stdout, showToolOutput: true }));
        process.stdout.write(`new session ${session.id}\n`);
        continue;
      }
      process.stdout.write(`unknown command: ${action ?? input} (try /help)\n`);
      continue;
    }

    const controller = new AbortController();
    active = controller;
    try {
      await agent.runTurn(input, { signal: controller.signal });
    } catch (error) {
      process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    } finally {
      active = undefined;
    }
  }

  rl.close();
  process.stdout.write(`session saved: ${session.path}\n`);
  return 0;
}
