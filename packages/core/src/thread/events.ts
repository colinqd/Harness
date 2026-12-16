import type { ApprovalPolicy } from "../permissions/approval.js";
import type { Usage } from "../types.js";
import type { Ask, Report, Task, ThreadCost } from "./types.js";
import type { UntrackedFile } from "./dirty.js";

export const THREAD_FORMAT_VERSION = 1 as const;

export interface ThreadEventBase {
  seq: number;
  at: string;
}

export type ThreadWorkspaceKind = "root" | "worktree" | "directory";

export interface ThreadStartEvent extends ThreadEventBase {
  type: "thread";
  v: typeof THREAD_FORMAT_VERSION;
  id: string;
  title: string;
  parentId?: string;
  workspace: string;
  workspaceKind: ThreadWorkspaceKind;
  model: string;
  /** Who answers ask-level tool calls in this thread; recorded so it is never silent. */
  approvalPolicy?: ApprovalPolicy;
  /** Set when this log was copied from another thread: that thread and the cut point. */
  forkedFrom?: { id: string; seq: number };
}

/** Written right after a fork so the log itself says where it came from. */
export interface ForkedFromEvent extends ThreadEventBase {
  type: "forked_from";
  parentId: string;
  /** The event seq in the parent log this thread was copied up to. */
  atSeq: number;
}

export interface TaskEvent extends ThreadEventBase {
  type: "task";
  task: Task;
}

export interface WorkspaceFallbackEvent extends ThreadEventBase {
  type: "workspace_fallback";
  path: string;
  /** git's own message; a fallback without a reason is a silent bug. */
  reason: string;
}

export interface WorkspaceSnapshotEvent extends ThreadEventBase {
  type: "workspace_snapshot";
  sourceWorkspace: string;
  sourceCommit: string;
  changedFiles: number;
  untrackedFiles: number;
  snapshotHash: string;
}

/**
 * Written when a fresh worktree gets its line-ending settings. A worktree whose
 * settings could not be applied still opens (the file tools normalize anyway),
 * but the event records it instead of hiding it.
 */
export interface WorkspaceConfigEvent extends ThreadEventBase {
  type: "workspace_config";
  path: string;
  /** `{ "core.autocrlf": "false", "core.eol": "lf" }` as written into the repo config. */
  settings: Record<string, string>;
  ok: boolean;
  error?: string;
}

/**
 * Untracked files that appeared while this run was executing. Reported, never
 * deleted: a person reading "done" should know the workspace gained files.
 */
export interface WorkspaceDirtyEvent extends ThreadEventBase {
  type: "workspace_dirty";
  files: UntrackedFile[];
}

export interface WaitingEvent extends ThreadEventBase {
  type: "waiting";
  reason: string;
  timerAt?: string;
}

export interface RunStartedEvent extends ThreadEventBase {
  type: "run_started";
  runner?: string;
}

export type WakeSource = "message" | "child_completed" | "timer";

export interface WakeEvent extends ThreadEventBase {
  type: "wake";
  source: WakeSource;
  from?: "parent" | "user";
  detail?: string;
}

export interface MessageEvent extends ThreadEventBase {
  type: "message";
  from: "parent" | "user" | "child";
  text: string;
}

export interface ChildSpawnedEvent extends ThreadEventBase {
  type: "child_spawned";
  childId: string;
  title: string;
}

export interface ChildCompletedEvent extends ThreadEventBase {
  type: "child_completed";
  childId: string;
  report: Report;
}

export interface ChildFailedEvent extends ThreadEventBase {
  type: "child_failed";
  childId: string;
  error: string;
  report: Report;
}

export interface ReportEvent extends ThreadEventBase {
  type: "report";
  report: Report;
}

export interface FailureEvent extends ThreadEventBase {
  type: "failure";
  error: string;
}

export interface AskEvent extends ThreadEventBase {
  type: "ask";
  askId: string;
  ask: Ask;
}

export interface ChildAskEvent extends ThreadEventBase {
  type: "child_ask";
  childId: string;
  askId: string;
  ask: Ask;
}

export interface AskResolvedEvent extends ThreadEventBase {
  type: "ask_resolved";
  askId: string;
  decision: "answered" | "escalated";
  answer?: string;
}

export interface AskAnsweredEvent extends ThreadEventBase {
  type: "ask_answered";
  childId: string;
  askId: string;
  answer: string;
}

export interface AskEscalatedEvent extends ThreadEventBase {
  type: "ask_escalated";
  childId: string;
  askId: string;
  title: string;
}

export interface ProviderUsageEvent extends ThreadEventBase {
  type: "provider_usage";
  usage: Usage;
  /** Model that produced this usage; mixed-model threads need it to price each turn. */
  model?: string;
  cost?: ThreadCost;
}

export interface ThreadCancelledEvent extends ThreadEventBase {
  type: "thread_cancelled";
  by: "user" | "web" | "parent";
  reason?: string;
}

export interface ArchivedEvent extends ThreadEventBase {
  type: "archived";
  reason?: string;
}

export type ThreadEvent =
  | ThreadStartEvent
  | ForkedFromEvent
  | TaskEvent
  | WorkspaceFallbackEvent
  | WorkspaceSnapshotEvent
  | WorkspaceConfigEvent
  | WorkspaceDirtyEvent
  | WaitingEvent
  | RunStartedEvent
  | WakeEvent
  | MessageEvent
  | ChildSpawnedEvent
  | ChildCompletedEvent
  | ChildFailedEvent
  | ReportEvent
  | FailureEvent
  | AskEvent
  | ChildAskEvent
  | AskResolvedEvent
  | AskAnsweredEvent
  | AskEscalatedEvent
  | ProviderUsageEvent
  | ThreadCancelledEvent
  | ArchivedEvent;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type ThreadEventInput = DistributiveOmit<ThreadEvent, "seq" | "at">;

export function isThreadStart(event: ThreadEvent): event is ThreadStartEvent {
  return event.type === "thread";
}

const EVENT_TYPES = new Set<string>([
  "thread",
  "task",
  "forked_from",
  "workspace_fallback",
  "workspace_snapshot",
  "workspace_config",
  "workspace_dirty",
  "waiting",
  "run_started",
  "wake",
  "message",
  "child_spawned",
  "child_completed",
  "child_failed",
  "report",
  "failure",
  "ask",
  "child_ask",
  "ask_resolved",
  "ask_answered",
  "ask_escalated",
  "provider_usage",
  "thread_cancelled",
  "archived",
]);

export function parseThreadLine(line: string): ThreadEvent | undefined {
  if (line.trim() === "") return undefined;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.type !== "string" || typeof record.seq !== "number" || typeof record.at !== "string") {
    return undefined;
  }
  return EVENT_TYPES.has(record.type) ? (value as ThreadEvent) : undefined;
}

export interface ThreadFileContents {
  events: ThreadEvent[];
  skippedLines: number;
}

export function parseThreadFile(content: string): ThreadFileContents {
  const events: ThreadEvent[] = [];
  let skippedLines = 0;
  for (const line of content.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const event = parseThreadLine(line);
    if (event) events.push(event);
    else skippedLines += 1;
  }
  return { events, skippedLines };
}
