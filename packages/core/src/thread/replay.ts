/**
 * Turn a thread's logs into something a person can read.
 *
 * The raw JSONL is the truth, but a thread's story is spread over two files: the
 * thread log holds turns (messages, task, report, failure) and each session holds
 * the steps inside them (tool calls, approvals, errors). Replay merges the two by
 * timestamp so "what did it do, in what order, and how did it end" has one answer.
 *
 * Nothing here is inferred: a step without a recorded result says so, and a
 * duration the log never captured stays absent rather than guessed.
 */
import type { SessionEvent } from "../session/event-log.js";
import type { ThreadEvent } from "./events.js";

export interface ReplayStep {
  /** 1-based across the whole thread, which is what `--step N` and fork `--at` mean. */
  index: number;
  at: string;
  tool: string;
  /** The one argument that explains the call: a command, a path, a task's first line. */
  detail?: string;
  ok?: boolean;
  durationMs?: number;
  input?: unknown;
  output?: string;
}

export type ReplayNoteKind =
  | "approval"
  | "refusal"
  | "error"
  | "report"
  | "usage"
  | "retry"
  | "compaction"
  | "delegate"
  | "gate"
  | "note";

export interface ReplayNote {
  at: string;
  kind: ReplayNoteKind;
  text: string;
}

export interface ReplayTurn {
  index: number;
  at: string;
  title: string;
  steps: ReplayStep[];
  notes: ReplayNote[];
}

export interface ReplayView {
  threadId: string;
  title: string;
  model: string;
  workspace: string;
  turns: ReplayTurn[];
  steps: number;
  notes: number;
}

export interface ReplayInput {
  events: readonly ThreadEvent[];
  /** One array per session that ran in this thread's workspace, in start order. */
  sessionEvents?: readonly (readonly SessionEvent[])[];
}

const TITLE_LIMIT = 80;

function firstLine(text: string): string {
  const line = text.split(/\r?\n/).map((part) => part.trim()).find((part) => part !== "") ?? "";
  return line.length > TITLE_LIMIT ? `${line.slice(0, TITLE_LIMIT)}…` : line;
}

/** The argument worth showing for a call: a command, then a path/pattern, then a task. */
export function describeToolInput(name: string, input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const record = input as Record<string, unknown>;
  for (const key of ["command", "path", "pattern", "task", "title", "url"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim() !== "") {
      return key === "task" ? firstLine(value) : value;
    }
  }
  const keys = Object.keys(record);
  return keys.length > 0 ? `(${keys.join(", ")})` : name;
}

interface Item {
  at: string;
  order: number;
  kind: "turn" | "step" | "note";
  title?: string;
  step?: ReplayStep;
  note?: ReplayNote;
}

export function replayThread(input: ReplayInput): ReplayView {
  const start = input.events.find((event) => event.type === "thread");
  const items: Item[] = [];
  let order = 0;
  const push = (item: Omit<Item, "order">): void => {
    items.push({ ...item, order: order++ });
  };

  for (const event of input.events) {
    if (event.type === "thread" || event.type === "task" || event.type === "forked_from") continue;
    if (event.type === "message") {
      push({ at: event.at, kind: "turn", title: `${event.from}: ${firstLine(event.text)}` });
      continue;
    }
    if (event.type === "report") {
      push({ at: event.at, kind: "note", note: { at: event.at, kind: "report", text: event.report.conclusion } });
      continue;
    }
    if (event.type === "failure") {
      push({ at: event.at, kind: "note", note: { at: event.at, kind: "error", text: event.error } });
      continue;
    }
    if (event.type === "provider_usage") {
      push({
        at: event.at,
        kind: "note",
        note: {
          at: event.at,
          kind: "usage",
          text: `${event.usage.inputTokens} in / ${event.usage.outputTokens} out${event.model ? ` (${event.model})` : ""}`,
        },
      });
      continue;
    }
    if (event.type === "workspace_dirty" || event.type === "workspace_fallback" || event.type === "ask" || event.type === "ask_escalated") {
      const text =
        event.type === "workspace_dirty"
          ? `left ${event.files.length} untracked file(s): ${event.files.map((file) => file.path).join(", ")}`
          : event.type === "workspace_fallback"
            ? `workspace fell back to a directory: ${event.reason}`
            : event.type === "ask"
              ? `ask: ${event.ask.title}`
              : `ask escalated: ${event.title}`;
      push({ at: event.at, kind: "note", note: { at: event.at, kind: "note", text } });
    }
  }

  // Steps and their side notes come from the sessions, in the order they happened.
  const pending = new Map<string, ReplayStep>();
  const steps: ReplayStep[] = [];
  const notes: Item[] = [];
  for (const events of input.sessionEvents ?? []) {
    for (const event of events) {
      switch (event.type) {
        case "assistant_message": {
          for (const block of event.blocks) {
            if (block.type !== "tool_call") continue;
            const step: ReplayStep = {
              index: steps.length + 1,
              at: event.at,
              tool: block.name,
              ...(describeToolInput(block.name, block.input) ? { detail: describeToolInput(block.name, block.input) } : {}),
              input: block.input,
            };
            steps.push(step);
            pending.set(block.id, step);
            notes.push({ at: event.at, order: 0, kind: "step", step });
          }
          break;
        }
        case "tool_result": {
          const step = pending.get(event.callId);
          if (!step) break;
          step.ok = event.ok;
          if (event.durationMs !== undefined) step.durationMs = event.durationMs;
          step.output = event.content;
          break;
        }
        case "permission": {
          notes.push({
            at: event.at,
            order: 0,
            kind: "note",
            note: {
              at: event.at,
              kind: event.allowed ? "approval" : "refusal",
              text: `${event.tool}: ${event.allowed ? "allowed" : "denied"} (${event.reason})`,
            },
          });
          break;
        }
        case "hook_denied": {
          notes.push({ at: event.at, order: 0, kind: "note", note: { at: event.at, kind: "refusal", text: `hook denied: ${event.reason}` } });
          break;
        }
        case "error": {
          notes.push({
            at: event.at,
            order: 0,
            kind: "note",
            note: { at: event.at, kind: "error", text: `${event.code ? `${event.code}: ` : ""}${event.message}` },
          });
          break;
        }
        case "compaction": {
          notes.push({ at: event.at, order: 0, kind: "note", note: { at: event.at, kind: "compaction", text: `dropped ${event.droppedMessages} messages` } });
          break;
        }
        case "provider_retry": {
          notes.push({
            at: event.at,
            order: 0,
            kind: "note",
            note: { at: event.at, kind: "retry", text: `retry ${event.attempt} after ${event.reason} (${event.waitMs}ms)` },
          });
          break;
        }
        case "subagent_spawned":
        case "subagent_report": {
          notes.push({
            at: event.at,
            order: 0,
            kind: "note",
            note: {
              at: event.at,
              kind: "delegate",
              text: event.type === "subagent_spawned" ? `subagent ${event.subagentId}: ${firstLine(event.task)}` : `subagent ${event.subagentId}: ${event.report.conclusion}`,
            },
          });
          break;
        }
        case "crew_spawned":
        case "crew_report": {
          notes.push({
            at: event.at,
            order: 0,
            kind: "note",
            note: {
              at: event.at,
              kind: "delegate",
              text: event.type === "crew_spawned" ? `crew ${event.threadId}: ${event.goal}` : `crew ${event.threadId}: ${event.report.conclusion}`,
            },
          });
          break;
        }
        case "gate_approved":
        case "gate_merged": {
          notes.push({
            at: event.at,
            order: 0,
            kind: "note",
            note: { at: event.at, kind: "gate", text: event.type === "gate_approved" ? `approved ${event.sha.slice(0, 7)} on ${event.branch}` : `merged ${event.branch} into ${event.base}` },
          });
          break;
        }
        default:
          break;
      }
    }
  }
  items.push(...notes);

  // One timeline, then split it at turn boundaries.
  items.sort((a, b) => (a.at === b.at ? a.order - b.order : a.at < b.at ? -1 : 1));
  const turns: ReplayTurn[] = [];
  let current: ReplayTurn | undefined;
  const openTurn = (at: string, title: string): ReplayTurn => {
    const turn: ReplayTurn = { index: turns.length + 1, at, title, steps: [], notes: [] };
    turns.push(turn);
    return turn;
  };
  const taskEvent = input.events.find((event) => event.type === "task");
  const fallbackTitle = taskEvent?.type === "task" ? firstLine(taskEvent.task.goal) : (start?.title ?? "thread");
  for (const item of items) {
    if (item.kind === "turn") {
      current = openTurn(item.at, item.title ?? "turn");
      continue;
    }
    if (current === undefined) current = openTurn(item.at, fallbackTitle);
    if (item.kind === "step" && item.step) current.steps.push(item.step);
    if (item.kind === "note" && item.note) current.notes.push(item.note);
  }

  return {
    threadId: start?.id ?? "",
    title: start?.title ?? "",
    model: start?.model ?? "",
    workspace: start?.workspace ?? "",
    turns,
    steps: steps.length,
    notes: items.filter((item) => item.kind === "note").length,
  };
}

export interface ReplayDivergence {
  kind: "step" | "outcome" | "none";
  index?: number;
  left?: string;
  right?: string;
}

/**
 * Where two runs of the same task stop agreeing: the first step whose tool,
 * argument or verdict differs, else the outcome (a report concluded differently,
 * or one side failed).
 */
export function diffReplays(left: ReplayView, right: ReplayView): ReplayDivergence {
  const stepsOf = (view: ReplayView): ReplayStep[] => view.turns.flatMap((turn) => turn.steps);
  const a = stepsOf(left);
  const b = stepsOf(right);
  const render = (step: ReplayStep): string =>
    `${step.tool}${step.detail ? ` ${JSON.stringify(step.detail)}` : ""}${step.ok === undefined ? "" : step.ok ? " → ok" : " → failed"}`;
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const one = a[index];
    const two = b[index];
    if (one === undefined || two === undefined) {
      return {
        kind: "step",
        index: index + 1,
        left: one === undefined ? "(no step)" : render(one),
        right: two === undefined ? "(no step)" : render(two),
      };
    }
    if (one.tool !== two.tool || one.detail !== two.detail || one.ok !== two.ok) {
      return { kind: "step", index: index + 1, left: render(one), right: render(two) };
    }
  }
  const outcome = (view: ReplayView): string => {
    const notes = view.turns.flatMap((turn) => turn.notes);
    const failure = notes.find((note) => note.kind === "error");
    if (failure) return `failed: ${failure.text}`;
    const report = notes.find((note) => note.kind === "report");
    return report ? `concluded: ${report.text}` : "(no outcome recorded)";
  };
  const leftOutcome = outcome(left);
  const rightOutcome = outcome(right);
  if (leftOutcome !== rightOutcome) {
    return { kind: "outcome", left: leftOutcome, right: rightOutcome };
  }
  return { kind: "none" };
}
