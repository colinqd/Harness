import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { HarnessError } from "../errors.js";
import {
  THREAD_FORMAT_VERSION,
  isThreadStart,
  parseThreadFile,
  type ThreadEvent,
  type ThreadEventInput,
  type ThreadStartEvent,
  type ThreadWorkspaceKind,
} from "./events.js";
import type { Report, Task, ThreadCost, ThreadStatus } from "./types.js";

const ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface ThreadCreateOptions {
  title: string;
  parentId?: string;
  workspace: string;
  workspaceKind?: ThreadWorkspaceKind;
  model: string;
  id?: string;
}

export interface ThreadInfo {
  id: string;
  title: string;
  parentId?: string;
  workspace: string;
  workspaceKind: ThreadWorkspaceKind;
  model: string;
  status: ThreadStatus;
  events: number;
  cost: ThreadCost;
  eventLogPath: string;
  updatedAt: string;
}

export interface ThreadMessage {
  from: "parent" | "user" | "child";
  text: string;
  at: string;
}

export class Thread {
  private readonly _events: ThreadEvent[];

  constructor(
    readonly id: string,
    readonly path: string,
    events: ThreadEvent[] = [],
  ) {
    this._events = [...events];
  }

  get events(): readonly ThreadEvent[] {
    return this._events;
  }

  get eventLogPath(): string {
    return this.path;
  }

  get lastSeq(): number {
    return this._events.at(-1)?.seq ?? 0;
  }

  append(input: ThreadEventInput): ThreadEvent {
    const event = { ...input, seq: this.lastSeq + 1, at: new Date().toISOString() } as ThreadEvent;
    appendFileSync(this.path, `${JSON.stringify(event)}\n`, "utf8");
    this._events.push(event);
    return event;
  }

  startEvent(): ThreadStartEvent | undefined {
    return this._events.find(isThreadStart);
  }

  get title(): string {
    return this.startEvent()?.title ?? "";
  }

  get parentId(): string | undefined {
    return this.startEvent()?.parentId;
  }

  get workspace(): string {
    return this.startEvent()?.workspace ?? "";
  }

  get workspaceKind(): ThreadWorkspaceKind | undefined {
    return this.startEvent()?.workspaceKind;
  }

  get model(): string {
    return this.startEvent()?.model ?? "";
  }

  /** Status is a projection of the log; callers never assign it. */
  get status(): ThreadStatus {
    let status: ThreadStatus = "working";
    for (const event of this._events) {
      if (status === "archived") break;
      switch (event.type) {
        case "run_started":
          status = "working";
          break;
        case "waiting":
          status = "waiting";
          break;
        case "wake":
          status = "working";
          break;
        case "report":
          status = "idle";
          break;
        case "failure":
          status = "failed";
          break;
        case "archived":
          status = "archived";
          break;
        default:
          break;
      }
    }
    return status;
  }

  get cost(): ThreadCost {
    let inputTokens = 0;
    let outputTokens = 0;
    let dollars: number | undefined;
    let sawUsage = false;

    for (const event of this._events) {
      if (event.type !== "provider_usage") continue;
      sawUsage = true;
      inputTokens += event.usage.inputTokens;
      outputTokens += event.usage.outputTokens;
      if (event.cost?.dollars !== undefined) dollars = (dollars ?? 0) + event.cost.dollars;
    }

    if (!sawUsage) {
      const report = this.report();
      if (report) {
        inputTokens = report.cost.inputTokens;
        outputTokens = report.cost.outputTokens;
        dollars = report.cost.dollars;
      }
    }

    return {
      inputTokens,
      outputTokens,
      ...(dollars !== undefined ? { dollars } : {}),
    };
  }

  task(): Task | undefined {
    for (let index = this._events.length - 1; index >= 0; index -= 1) {
      const event = this._events[index]!;
      if (event.type === "task") return event.task;
    }
    return undefined;
  }

  report(): Report | undefined {
    for (let index = this._events.length - 1; index >= 0; index -= 1) {
      const event = this._events[index]!;
      if (event.type === "report") return event.report;
    }
    return undefined;
  }

  messages(): ThreadMessage[] {
    return this._events
      .filter((event): event is Extract<ThreadEvent, { type: "message" }> => event.type === "message")
      .map((event) => ({ from: event.from, text: event.text, at: event.at }));
  }

  /** The latest waiting event's timer, used by tick(); undefined when no timer is pending. */
  pendingTimer(): string | undefined {
    for (let index = this._events.length - 1; index >= 0; index -= 1) {
      const event = this._events[index]!;
      if (event.type === "waiting") return event.timerAt;
      if (
        event.type === "wake" ||
        event.type === "run_started" ||
        event.type === "report" ||
        event.type === "failure" ||
        event.type === "archived"
      ) {
        return undefined;
      }
    }
    return undefined;
  }

  /** True when the current waiting comes from the runtime's concurrency queue. */
  isQueued(): boolean {
    for (let index = this._events.length - 1; index >= 0; index -= 1) {
      const event = this._events[index]!;
      if (event.type === "waiting") return event.reason.startsWith("queued:");
      if (
        event.type === "wake" ||
        event.type === "run_started" ||
        event.type === "report" ||
        event.type === "failure" ||
        event.type === "archived"
      ) {
        return false;
      }
    }
    return false;
  }
}

export class ThreadStore {
  readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  create(options: ThreadCreateOptions): Thread {
    const id = options.id ?? newThreadId();
    if (!ID_PATTERN.test(id)) throw new HarnessError(`invalid thread id: ${id}`, "thread_id");
    const path = this.pathFor(id);
    if (existsSync(path)) throw new HarnessError(`thread already exists: ${id}`, "thread_exists");
    mkdirSync(dirname(path), { recursive: true });

    const thread = new Thread(id, path, []);
    thread.append({
      type: "thread",
      v: THREAD_FORMAT_VERSION,
      id,
      title: options.title,
      ...(options.parentId ? { parentId: options.parentId } : {}),
      workspace: resolve(options.workspace),
      workspaceKind: options.workspaceKind ?? "directory",
      model: options.model,
    });
    return thread;
  }

  open(id: string): Thread {
    const path = this.pathFor(id);
    if (!existsSync(path)) throw new HarnessError(`thread not found: ${id}`, "thread_not_found");
    const { events, skippedLines } = parseThreadFile(readFileSync(path, "utf8"));
    if (events.length === 0 || !isThreadStart(events[0]!)) {
      throw new HarnessError(`thread log has no thread header: ${id}`, "thread_corrupt");
    }
    if (events[0]!.id !== id) {
      throw new HarnessError(`thread header id mismatch: ${id}`, "thread_corrupt");
    }
    if (skippedLines > 0) {
      process.emitWarning(`thread ${id}: skipped ${skippedLines} malformed log lines`);
    }
    return new Thread(id, path, events);
  }

  list(): ThreadInfo[] {
    if (!existsSync(this.root)) return [];
    const infos: ThreadInfo[] = [];
    for (const name of readdirSync(this.root)) {
      if (!ID_PATTERN.test(name)) continue;
      const path = join(this.root, name, "events.jsonl");
      if (!existsSync(path)) continue;
      try {
        const { events } = parseThreadFile(readFileSync(path, "utf8"));
        const header = events.find(isThreadStart);
        if (!header) continue;
        infos.push(this.info(new Thread(header.id, path, events)));
      } catch {
        continue;
      }
    }
    return infos.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  info(thread: Thread): ThreadInfo {
    const header = thread.startEvent()!;
    return {
      id: header.id,
      title: header.title,
      ...(header.parentId ? { parentId: header.parentId } : {}),
      workspace: header.workspace,
      workspaceKind: header.workspaceKind,
      model: header.model,
      status: thread.status,
      events: thread.events.length,
      cost: thread.cost,
      eventLogPath: thread.path,
      updatedAt: statSync(thread.path).mtime.toISOString(),
    };
  }

  pathFor(id: string): string {
    if (!ID_PATTERN.test(id)) throw new HarnessError(`invalid thread id: ${id}`, "thread_id");
    return join(this.root, id, "events.jsonl");
  }
}

export function newThreadId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return `th-${stamp}-${randomBytes(3).toString("hex")}`;
}
