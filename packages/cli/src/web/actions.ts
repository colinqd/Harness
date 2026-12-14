import { appendFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  HarnessError,
  ThreadRuntime,
  ThreadStore,
  parseThreadFile,
  type Ask,
  type ThreadInfo,
} from "@harness/core";
import { threadRoot } from "./paths.js";

/** One line per write the console performed; the audit trail is not thread state. */
export const WEB_ACTIONS_PATH = [".harness", "web-actions.jsonl"] as const;

export type WebActionKind = "cancel" | "message" | "decision";

export interface WebActionInput {
  workspace: string;
  action: WebActionKind;
  threadId: string;
  ip?: string;
  ok: boolean;
  detail?: string;
}

export interface OpenAsk {
  askId: string;
  title: string;
  context: string;
  options: Ask["options"];
  recommended?: number;
  at: string;
}

export interface WebActionResult {
  thread: ThreadInfo;
  detail?: string;
}

export function appendWebAction(input: WebActionInput): void {
  const path = join(input.workspace, ...WEB_ACTIONS_PATH);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(
    path,
    `${JSON.stringify({
      type: "web_action",
      at: new Date().toISOString(),
      action: input.action,
      threadId: input.threadId,
      ip: input.ip ?? "loopback",
      ok: input.ok,
      ...(input.detail ? { detail: input.detail } : {}),
    })}\n`,
    "utf8",
  );
}

function runtimeFor(workspace: string): ThreadRuntime {
  return new ThreadRuntime({ workspaceRoot: workspace });
}

function statusOf(workspace: string, id: string): ThreadInfo {
  const info = new ThreadStore(threadRoot(workspace)).list().find((thread) => thread.id === id);
  if (!info) throw new HarnessError(`no such thread: ${id}`, "thread_not_found");
  return info;
}

/**
 * Records the user's cancellation in the thread log. A thread owned by another
 * process keeps running: the event is the intent, not a cross-process signal.
 */
export function cancelThread(workspace: string, id: string, reason?: string): WebActionResult {
  const store = new ThreadStore(threadRoot(workspace));
  const thread = store.open(id);
  if (thread.status === "archived") throw new HarnessError(`thread ${id} is archived`, "thread_archived");
  if (thread.status === "idle" || thread.status === "failed") {
    return { thread: statusOf(workspace, id), detail: `already ${thread.status}` };
  }
  thread.append({ type: "thread_cancelled", by: "web", ...(reason ? { reason } : {}) });
  return { thread: statusOf(workspace, id) };
}

export function sendMessage(workspace: string, id: string, text: string): WebActionResult {
  if (text.trim() === "") throw new HarnessError("message text is empty", "thread_message");
  const runtime = runtimeFor(workspace);
  const status = runtime.sendMessage(id, text, "user");
  return { thread: statusOf(workspace, id), detail: `wake=${String(status.status !== "working")}` };
}

export function answerAsk(workspace: string, id: string, askId: string, answer: string): WebActionResult {
  if (answer.trim() === "") throw new HarnessError("answer is empty", "thread_ask_answer");
  const runtime = runtimeFor(workspace);
  runtime.resolveAsk(id, askId, { answer });
  return { thread: statusOf(workspace, id) };
}

/** Thread asks that no `ask_resolved` event has settled yet, newest first per askId. */
export function readOpenAsks(workspace: string, id: string): OpenAsk[] {
  const path = join(threadRoot(workspace), id, "events.jsonl");
  if (!existsSync(path)) return [];
  const { events } = parseThreadFile(readFileSync(path, "utf8"));
  const asks = new Map<string, OpenAsk>();
  const resolved = new Set<string>();
  for (const event of events) {
    if (event.type === "ask") {
      asks.set(event.askId, {
        askId: event.askId,
        title: event.ask.title,
        context: event.ask.context,
        options: event.ask.options,
        ...(event.ask.recommended !== undefined ? { recommended: event.ask.recommended } : {}),
        at: event.at,
      });
    } else if (event.type === "ask_resolved") {
      resolved.add(event.askId);
    }
  }
  return [...asks.values()].filter((ask) => !resolved.has(ask.askId)).reverse();
}
