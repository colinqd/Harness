import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import {
  AutomationStore,
  MemoryStore,
  SessionStore,
  ThreadStore,
  describeUntracked,
  surprisingFiles,
  formatCost,
  parseSessionFile,
  parseThreadLine,
  type AutomationRecord,
  type CostInfo,
  type MemoryEntry,
  type SessionEvent,
  type ThreadEvent,
  type ThreadInfo,
} from "@harness/core";
import { sessionRoot, threadRoot } from "./paths.js";
import type { OpenAsk } from "./actions.js";
import { readOpenAsks } from "./actions.js";

/** One row of the thread table; the JSON API and the HTML page use the same shape. */
export interface ThreadRow {
  id: string;
  title: string;
  status: ThreadInfo["status"];
  model: string;
  parentId?: string;
  workspace: string;
  workspaceKind: ThreadInfo["workspaceKind"];
  updatedAt: string;
  events: number;
  cost: CostInfo;
  costText: string;
}

export interface TimelineEntry {
  seq: number;
  at: string;
  type: string;
  source: "thread" | "session";
  group: EventGroup;
  summary: string;
  /** Tool name for `tool_result` events. */
  tool?: string;
  /** Whether the tool call succeeded; absent for non-tool events. */
  ok?: boolean;
  /** Tool duration when the log recorded one. */
  ms?: number;
  /** Untruncated text for long output; the page collapses it behind a summary line. */
  detail?: string;
}

export type EventGroup = "user" | "assistant" | "tool" | "permission" | "hook" | "error" | "warn" | "gate" | "automation" | "meta";

export interface ActivityEntry {
  at: string;
  type: string;
  group: EventGroup;
  summary: string;
}

export interface AutomationRow {
  id: string;
  prompt: string;
  enabled: boolean;
  spec: string;
  nextRunAt: string;
  lastRunAt?: string;
  lastRunCostText?: string;
  runningSince?: string;
}

export interface BoardOverview {
  workspace: string;
  threads: ThreadRow[];
  /** Thread id -> number of open asks; the sidebar calls these "needs-you". */
  needsYou: Record<string, number>;
  daemon: { running: boolean; lock: string };
  total: { cost: CostInfo; text: string };
  automations: AutomationRow[];
  memory: MemoryEntry[];
  activity: { gate: ActivityEntry[]; automation: ActivityEntry[] };
}

/** One row of the /board view: every thread that shared a workspace, rolled up. */
export interface WorkspaceGroup {
  workspace: string;
  /** Repository (or plain directory) name shown as the row title. */
  repo: string;
  /** Current git branch when the workspace is a checkout; absent otherwise. */
  branch?: string;
  kind: ThreadInfo["workspaceKind"];
  threadIds: string[];
  active: number;
  needsYou: number;
  cost: CostInfo;
  costText: string;
  lastActivity: string;
}

export interface BoardView {
  workspace: string;
  generatedAt: string;
  groups: WorkspaceGroup[];
  totals: { threads: number; active: number; needsYou: number; cost: CostInfo; text: string };
  gate: ActivityEntry[];
  automations: AutomationRow[];
}

export interface ThreadDetail {
  thread: ThreadRow;
  events: TimelineEntry[];
  /** Asks no decision has settled yet; the page renders one card each. */
  asks: OpenAsk[];
}

const SUMMARY_LIMIT = 240;

export { threadRoot, sessionRoot } from "./paths.js";

/** Open asks per thread: `ask` events the log never settled with `ask_resolved`. */
export function readNeedsYou(workspace: string, threads: ThreadRow[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const thread of threads) {
    let open = 0;
    for (const event of readThreadEvents(join(threadRoot(workspace), thread.id, "events.jsonl"))) {
      if (event.type === "ask") open += 1;
      else if (event.type === "ask_resolved") open = Math.max(0, open - 1);
    }
    if (open > 0) counts[thread.id] = open;
  }
  return counts;
}

/** The automation daemon writes a lock file while it holds the run loop. */
export function readDaemon(workspace: string): { running: boolean; lock: string } {
  const lock = join(workspace, ".harness", "automations.lock");
  return { running: existsSync(lock), lock };
}

/** Groups threads by workspace and adds the branch each checkout is on. */
export function readBoard(workspace: string): BoardView {
  const overview = readOverview(workspace);
  const byWorkspace = new Map<string, ThreadRow[]>();
  for (const thread of overview.threads) {
    const key = resolve(thread.workspace);
    const bucket = byWorkspace.get(key);
    if (bucket) bucket.push(thread);
    else byWorkspace.set(key, [thread]);
  }

  const branchCache = new Map<string, string | undefined>();
  const groups: WorkspaceGroup[] = [];
  for (const [path, rows] of [...byWorkspace.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const cost = rows.reduce<CostInfo>(
      (total, row) => ({
        tokens: total.tokens + row.cost.tokens,
        tokensByKind: {
          input: total.tokensByKind.input + row.cost.tokensByKind.input,
          output: total.tokensByKind.output + row.cost.tokensByKind.output,
          cached: total.tokensByKind.cached + row.cost.tokensByKind.cached,
        },
        ...(total.dollars !== undefined || row.cost.dollars !== undefined
          ? { dollars: (total.dollars ?? 0) + (row.cost.dollars ?? 0) }
          : {}),
      }),
      { tokens: 0, tokensByKind: { input: 0, output: 0, cached: 0 }, dollars: 0 },
    );
    if (!branchCache.has(path)) branchCache.set(path, readBranch(path));
    const branch = branchCache.get(path);
    groups.push({
      workspace: path,
      repo: repoName(path),
      ...(branch ? { branch } : {}),
      kind: rows[0]!.workspaceKind,
      threadIds: rows.map((row) => row.id),
      active: rows.filter((row) => row.status === "working" || row.status === "waiting").length,
      needsYou: rows.reduce((total, row) => total + (overview.needsYou[row.id] ?? 0), 0),
      cost,
      costText: formatCost(cost),
      lastActivity: rows.map((row) => row.updatedAt).sort().at(-1) ?? "",
    });
  }

  const active = groups.reduce((total, group) => total + group.active, 0);
  const needsYou = groups.reduce((total, group) => total + group.needsYou, 0);
  return {
    workspace,
    generatedAt: new Date().toISOString(),
    groups,
    totals: { threads: overview.threads.length, active, needsYou, cost: overview.total.cost, text: overview.total.text },
    gate: overview.activity.gate,
    automations: overview.automations,
  };
}

/** Branch of a checkout, read live; the log does not store it and inventing one would lie. */
function readBranch(path: string): string | undefined {
  try {
    const result = spawnSync("git", ["-C", path, "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
      timeout: 5_000,
      windowsHide: true,
    });
    const name = (result.stdout ?? "").trim();
    if (result.status !== 0 || name === "" || name === "HEAD") return undefined;
    return name;
  } catch {
    return undefined;
  }
}

function repoName(path: string): string {
  try {
    const result = spawnSync("git", ["-C", path, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      timeout: 5_000,
      windowsHide: true,
    });
    const root = (result.stdout ?? "").trim();
    if (result.status === 0 && root !== "") return root.split(/[\\/]/).filter(Boolean).at(-1) ?? root;
  } catch {
    // fall through to the directory name
  }
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

export function readThreads(workspace: string): ThreadRow[] {
  const infos = new ThreadStore(threadRoot(workspace)).list();
  return infos.map(toRow);
}

export function readOverview(workspace: string): BoardOverview {
  const threads = readThreads(workspace);
  const top = threads.filter((thread) => !thread.parentId);
  const totalCost = top.reduce<CostInfo>(
    (total, thread) => ({
      tokens: total.tokens + thread.cost.tokens,
      tokensByKind: {
        input: total.tokensByKind.input + thread.cost.tokensByKind.input,
        output: total.tokensByKind.output + thread.cost.tokensByKind.output,
        cached: total.tokensByKind.cached + thread.cost.tokensByKind.cached,
      },
      ...(total.dollars !== undefined || thread.cost.dollars !== undefined
        ? { dollars: (total.dollars ?? 0) + (thread.cost.dollars ?? 0) }
        : {}),
    }),
    { tokens: 0, tokensByKind: { input: 0, output: 0, cached: 0 }, dollars: 0 },
  );
  return {
    workspace,
    threads,
    needsYou: readNeedsYou(workspace, threads),
    daemon: readDaemon(workspace),
    total: { cost: totalCost, text: formatCost(totalCost) },
    automations: readAutomations(workspace),
    memory: readMemory(workspace),
    activity: readActivity(workspace),
  };
}

export function readThreadDetail(workspace: string, id: string): ThreadDetail | undefined {
  const threads = readThreads(workspace);
  const row = threads.find((thread) => thread.id === id);
  if (!row) return undefined;
  return { thread: row, events: readTimeline(workspace, row), asks: readOpenAsks(workspace, row.id) };
}

/** Thread events plus the session events of every session that ran in this thread's workspace. */
export function readTimeline(workspace: string, thread: ThreadRow): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  const threadPath = join(threadRoot(workspace), thread.id, "events.jsonl");
  if (existsSync(threadPath)) {
    for (const event of readThreadEvents(threadPath)) {
      entries.push(fromThreadEvent(event));
    }
  }
  const target = resolve(thread.workspace ?? "");
  for (const session of new SessionStore(sessionRoot(workspace)).list()) {
    if (!session.workspace || resolve(session.workspace) !== target) continue;
    for (const event of readSessionEvents(session.path)) {
      entries.push(fromSessionEvent(event));
    }
  }
  return entries.sort((a, b) => a.at.localeCompare(b.at) || a.seq - b.seq);
}

export function readAutomations(workspace: string): AutomationRow[] {
  const records = new AutomationStore(join(workspace, ".harness", "automations.json")).load();
  return records.map((record) => ({
    id: record.id,
    prompt: record.prompt,
    enabled: record.enabled,
    spec: describe(record),
    nextRunAt: record.nextRunAt,
    ...(record.lastRunAt ? { lastRunAt: record.lastRunAt } : {}),
    ...(record.lastRunCost ? { lastRunCostText: formatCost(record.lastRunCost) } : {}),
    ...(record.runningSince ? { runningSince: record.runningSince } : {}),
  }));
}

export function readMemory(workspace: string): MemoryEntry[] {
  return MemoryStore.inWorkspace(workspace).list();
}

/** Gate and automation events live outside threads; the overview shows the newest ones. */
export function readActivity(workspace: string, limit = 20): { gate: ActivityEntry[]; automation: ActivityEntry[] } {
  return { gate: readGateActivity(workspace, limit), automation: readAutomationActivity(workspace, limit) };
}

function readGateActivity(workspace: string, limit: number): ActivityEntry[] {
  const marker = join(workspace, ".harness", "gate", "session.id");
  if (!existsSync(marker)) return [];
  const id = readFileSync(marker, "utf8").trim();
  if (id === "") return [];
  let path: string;
  try {
    path = new SessionStore(sessionRoot(workspace)).pathFor(id);
  } catch {
    return [];
  }
  if (!existsSync(path)) return [];
  return readSessionEvents(path)
    .filter((event) => event.type === "gate_approved" || event.type === "gate_merged")
    .map((event) => toActivity(fromSessionEvent(event)))
    .slice(-limit)
    .reverse();
}

function readAutomationActivity(workspace: string, limit: number): ActivityEntry[] {
  const path = join(workspace, ".harness", "automations.events.jsonl");
  if (!existsSync(path)) return [];
  const entries: ActivityEntry[] = [];
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    if (line.trim() === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof value !== "object" || value === null) continue;
    const record = value as Record<string, unknown>;
    if (typeof record.type !== "string" || typeof record.at !== "string") continue;
    entries.push({
      at: record.at,
      type: record.type,
      group: "automation",
      summary: automationSummary(record),
    });
  }
  return entries.slice(-limit).reverse();
}

export function toRow(info: ThreadInfo): ThreadRow {
  return {
    id: info.id,
    title: info.title,
    status: info.status,
    model: info.model,
    ...(info.parentId ? { parentId: info.parentId } : {}),
    workspace: info.workspace,
    workspaceKind: info.workspaceKind,
    updatedAt: info.updatedAt,
    events: info.events,
    cost: info.cost,
    costText: formatCost(info.cost),
  };
}

function fromThreadEvent(event: ThreadEvent): TimelineEntry {
  return {
    seq: event.seq,
    at: event.at,
    type: event.type,
    source: "thread",
    group: groupOfThread(event),
    summary: summaryOf(threadSummary(event)),
  };
}

function fromSessionEvent(event: SessionEvent): TimelineEntry {
  const text = sessionSummary(event);
  const entry: TimelineEntry = {
    seq: event.seq,
    at: event.at,
    type: event.type,
    source: "session",
    group: groupOfSession(event),
    summary: summaryOf(text),
  };
  if (event.type === "tool_result") {
    entry.tool = event.name;
    entry.ok = event.ok;
    if (typeof event.durationMs === "number") entry.ms = event.durationMs;
    entry.detail = event.content;
  } else if (text.length > SUMMARY_LIMIT) {
    entry.detail = text;
  }
  return entry;
}

function toActivity(entry: TimelineEntry): ActivityEntry {
  return { at: entry.at, type: entry.type, group: entry.group, summary: entry.summary };
}

function readThreadEvents(path: string): ThreadEvent[] {
  const events: ThreadEvent[] = [];
  if (!existsSync(path)) return events;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const event = parseThreadLine(line);
    if (event) events.push(event);
  }
  return events;
}

function readSessionEvents(path: string): SessionEvent[] {
  const { events } = parseSessionFile(readFileSync(path, "utf8"));
  return events;
}

function summaryOf(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > SUMMARY_LIMIT ? `${flat.slice(0, SUMMARY_LIMIT)}…` : flat;
}

function threadSummary(event: ThreadEvent): string {
  switch (event.type) {
    case "thread":
      return `${event.title} (${event.model}, ${event.workspaceKind})`;
    case "task":
      return event.task.goal;
    case "workspace_fallback":
      return `fell back to a directory: ${event.reason}`;
    case "workspace_snapshot":
      return `snapshot ${event.changedFiles} tracked / ${event.untrackedFiles} untracked (${event.snapshotHash.slice(0, 12)})`;
    case "forked_from":
      return `forked from ${event.parentId} at seq ${event.atSeq}`;
    case "workspace_dirty":
      // Files the run left behind, split by who wrote them: the task's own files
      // are unsaved work, while a file only the shell could have produced is not.
      return `left behind ${describeUntracked(event.files)}`;
    case "workspace_config": {
      const settings = Object.entries(event.settings)
        .map(([key, value]) => `${key}=${value}`)
        .join(" ");
      return event.ok ? `worktree config ${settings}` : `worktree config failed (${event.error ?? "unknown"}): ${settings}`;
    }
    case "waiting":
      return event.reason;
    case "run_started":
      return "run started";
    case "wake":
      return `woken by ${event.source}`;
    case "message":
      return `${event.from}: ${event.text}`;
    case "child_spawned":
      return `spawned ${event.childId}: ${event.title}`;
    case "child_completed":
      return `${event.childId}: ${event.report.conclusion}`;
    case "child_failed":
      return `${event.childId} failed: ${event.error}`;
    case "report":
      return event.report.conclusion;
    case "failure":
      return event.error;
    case "ask":
      return event.ask?.title ?? "ask";
    case "child_ask":
      return `${event.childId}: ${event.ask?.title ?? "ask"}`;
    case "ask_resolved":
      return event.decision === "answered" ? `answered: ${event.answer ?? ""}` : "escalated to a person";
    case "ask_answered":
      return `answered: ${event.answer}`;
    case "ask_escalated":
      return "escalated to a person";
    case "thread_cancelled":
      return `cancelled by ${event.by}${event.reason ? `: ${event.reason}` : ""}`;
    case "provider_usage":
      return `${event.model}: ${event.usage.inputTokens} in / ${event.usage.outputTokens} out`;
    case "archived":
      return "archived";
    default:
      return String(event satisfies never);
  }
}

function sessionSummary(event: SessionEvent): string {
  switch (event.type) {
    case "session":
      return `${event.model} (${event.provider})`;
    case "user_message":
      return event.text;
    case "assistant_message":
      return event.blocks
        .map((block) => (block.type === "text" ? block.text : `${block.name}(${JSON.stringify(block.input)})`))
        .join(" ");
    case "tool_result":
      return `${event.name} ${event.ok ? "ok" : "failed"}: ${event.content}`;
    case "permission_asked":
      return `asked to run ${event.tool}`;
    case "permission":
      return `${event.tool}: ${event.allowed ? "allowed" : "denied"} (${event.reason})`;
    case "error":
      return `${event.code ? `${event.code}: ` : ""}${event.message}`;
    case "turn_end":
      return `turn ended: ${event.reason}`;
    case "provider_retry":
      return `retry ${event.attempt} after ${event.reason} (${event.waitMs}ms)`;
    case "compaction":
      return `dropped ${event.droppedMessages} messages`;
    case "gate_approved":
      return `approved ${event.sha.slice(0, 7)} on ${event.branch}`;
    case "gate_merged":
      return `merged ${event.branch} into ${event.base} (${event.sha.slice(0, 7)})`;
    case "instruction_loaded":
      return event.sources.join(" → ");
    case "subagent_spawned":
      return `subagent ${event.subagentId}: ${event.task}`;
    case "subagent_report":
      return `subagent ${event.subagentId}: ${event.report.conclusion}`;
    case "crew_spawned":
      return `crew thread ${event.threadId}: ${event.goal}`;
    case "crew_report":
      return `crew ${event.threadId}: ${event.report.conclusion}`;
    default:
      return event.type;
  }
}

function automationSummary(record: Record<string, unknown>): string {
  const id = typeof record.id === "string" ? record.id : "automation";
  if (record.type === "automation_fired") return `${id} fired (next ${String(record.nextRunAt ?? "")})`;
  if (record.type === "automation_skipped") return `${id} skipped: ${String(record.reason ?? "")}`;
  if (record.type === "automation_caught_up") return `${id} caught up ${String(record.missed ?? 0)} slot(s)`;
  return id;
}

function describe(record: AutomationRecord): string {
  return record.spec.kind === "interval" ? `every ${record.spec.minutes}m` : `daily at ${record.spec.at}`;
}

const SESSION_GROUPS: Partial<Record<SessionEvent["type"], EventGroup>> = {
  user_message: "user",
  assistant_message: "assistant",
  tool_result: "tool",
  permission: "permission",
  permission_asked: "permission",
  error: "error",
  gate_approved: "gate",
  gate_merged: "gate",
  hook_denied: "hook",
  hook_event: "hook",
};

function groupOfSession(event: SessionEvent): EventGroup {
  return SESSION_GROUPS[event.type] ?? "meta";
}

function groupOfThread(event: ThreadEvent): EventGroup {
  if (event.type === "failure") return "error";
  if (event.type === "message") return event.from === "user" ? "user" : "assistant";
  if (event.type === "workspace_fallback") return "error";
  // Yellow only for the files no file tool admits to writing; the task's own
  // output is news, not a warning.
  if (event.type === "workspace_dirty") return surprisingFiles(event.files).length > 0 ? "warn" : "meta";
  return "meta";
}
