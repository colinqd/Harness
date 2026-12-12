import { Agent } from "../agent/agent.js";
import type { HarnessConfig } from "../config.js";
import { HarnessError } from "../errors.js";
import { PermissionEngine } from "../permissions/engine.js";
import { createSafetyPolicy } from "../permissions/safety.js";
import type { SessionEventInput } from "../session/event-log.js";
import { SessionStore, type Session } from "../session/store.js";
import { SubagentPool } from "../subagents/pool.js";
import { createSpawnSubagentTool } from "../subagents/tool.js";
import { ThreadRuntime, type ThreadRunner } from "../thread/runtime.js";
import { newThreadId, type Thread } from "../thread/store.js";
import type { Task } from "../thread/types.js";
import { createDefaultRegistry } from "../tools/index.js";
import type { Provider, Usage } from "../types.js";
import { createRaiseAskTool, createSpawnCrewThreadTool } from "./tool.js";
import {
  CREW_SYSTEM_PROMPT,
  renderCrewBrief,
  type CrewAsk,
  type CrewCost,
  type CrewDecision,
  type CrewOwnerState,
  type CrewReport,
  type CrewTask,
  type CrewTaskInput,
} from "./types.js";
import { claimOwnership, transferOwnership, validateTask } from "./validate.js";

export interface CrewRuntimeOptions {
  runtime: ThreadRuntime;
  config: HarnessConfig;
  provider: Provider;
  maxCrewDepth?: number;
}

export interface CrewSpawnInput {
  task: CrewTaskInput;
  parentSession?: Session;
  crewDepth?: number;
}

export interface CrewRunResult {
  threadId: string;
  report: CrewReport;
  failed: boolean;
}

interface CrewRecord {
  threadId: string;
  parentSession?: Session;
  asks: CrewAsk[];
  settled: Map<string, "answered" | "rejected" | "escalated">;
  owner: CrewOwnerState;
  failed: boolean;
  report?: CrewReport;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

const DEFAULT_MAX_CREW_DEPTH = 1;

export class CrewRuntime {
  readonly runtime: ThreadRuntime;
  readonly maxCrewDepth: number;
  private readonly config: HarnessConfig;
  private readonly provider: Provider;
  private readonly sessions: SessionStore;
  private readonly records = new Map<string, CrewRecord>();

  constructor(options: CrewRuntimeOptions) {
    this.runtime = options.runtime;
    this.config = options.config;
    this.provider = options.provider;
    this.sessions = new SessionStore(options.config.sessionDir);
    this.maxCrewDepth = normalizeDepth(options.maxCrewDepth ?? DEFAULT_MAX_CREW_DEPTH);
  }

  /** Depth 0 is the captain; a crew thread runs at depth 1 and may not spawn another crew. */
  async spawn(input: CrewSpawnInput): Promise<CrewRunResult> {
    const depth = input.crewDepth ?? 0;
    if (depth >= this.maxCrewDepth) {
      throw new HarnessError(
        `crew depth limit reached: a crew thread cannot spawn another crew thread (max depth ${this.maxCrewDepth})`,
        "crew_depth",
      );
    }
    const task = validateTask(input.task);
    const threadId = newThreadId();
    const record: CrewRecord = {
      threadId,
      ...(input.parentSession ? { parentSession: input.parentSession } : {}),
      asks: [],
      settled: new Map(),
      owner: claimOwnership({ unitId: threadId }, defaultOwner(threadId)),
      failed: false,
    };
    this.records.set(threadId, record);

    const done = deferred<CrewReport>();
    const runner: ThreadRunner = async (thread, _task, signal) => {
      try {
        const outcome = await this.runCrew(thread, task, record, signal);
        record.report = outcome.report;
        record.failed = outcome.failed;
        done.resolve(outcome.report);
        return outcome.report.conclusion;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const report = failureReport(message, record.asks);
        record.report = report;
        record.failed = true;
        done.resolve(report);
        throw error;
      }
    };

    this.runtime.createThread({
      id: threadId,
      title: `crew: ${task.goal}`.slice(0, 80),
      task: toThreadTask(task),
      runner,
    });
    input.parentSession?.append({
      type: "crew_spawned",
      threadId,
      goal: task.goal,
      doneCriteria: task.done_criteria,
      ...(task.scope_out.length > 0 ? { scopeOut: task.scope_out } : {}),
      depth,
      owner: record.owner.owner,
    });

    const report = await done.promise;
    input.parentSession?.append({
      type: "crew_report",
      threadId,
      report,
      ...(record.failed ? { failed: true } : {}),
    });
    return { threadId, report, failed: record.failed };
  }

  reportFor(threadId: string): CrewReport | undefined {
    return this.records.get(threadId)?.report;
  }

  ownerFor(threadId: string): string | undefined {
    return this.records.get(threadId)?.owner.owner;
  }

  /** Rebuild asks, settlements and owners from a parent session log. */
  recover(parentSession: Session): { threads: number; pendingAsks: number } {
    let threads = 0;
    for (const event of parentSession.events) {
      switch (event.type) {
        case "crew_spawned": {
          const record = this.ensureRecord(event.threadId, parentSession);
          record.owner = { unitId: event.threadId, owner: event.owner ?? defaultOwner(event.threadId) };
          threads += 1;
          break;
        }
        case "crew_report": {
          const record = this.ensureRecord(event.threadId, parentSession);
          record.report = event.report;
          record.failed = event.failed === true;
          for (const ask of event.report.asks) {
            if (!record.asks.some((item) => item.title === ask.title)) record.asks.push(ask);
          }
          break;
        }
        case "crew_decision":
        case "crew_ask_rejected":
        case "crew_ask_escalated": {
          const record = this.ensureRecord(event.threadId, parentSession);
          record.settled.set(
            event.askTitle,
            event.type === "crew_decision" ? "answered" : event.type === "crew_ask_rejected" ? "rejected" : "escalated",
          );
          break;
        }
        case "crew_owner_changed": {
          const record = this.ensureRecord(event.threadId, parentSession);
          record.owner = { unitId: event.threadId, owner: event.to };
          break;
        }
        default:
          break;
      }
    }
    const pendingAsks = [...this.records.values()].reduce(
      (total, record) => total + this.pendingAsks(record.threadId).length,
      0,
    );
    return { threads, pendingAsks };
  }

  pendingAsks(threadId: string): CrewAsk[] {
    const record = this.require(threadId);
    return record.asks.filter((ask) => !record.settled.has(ask.title));
  }

  answerAsk(
    threadId: string,
    input: { askTitle: string; decision: string; by: "parent" | "user"; rationale?: string },
  ): CrewDecision {
    const record = this.require(threadId);
    this.requireOpenAsk(record, input.askTitle);
    if (input.decision.trim() === "") {
      throw new HarnessError("invalid decision: answer must not be empty", "crew_ask_answer");
    }
    const event: CrewDecision = {
      askTitle: input.askTitle,
      decision: input.decision,
      by: input.by,
      ...(input.rationale ? { rationale: input.rationale } : {}),
    };
    this.appendParent(record, {
      type: "crew_decision",
      threadId,
      askTitle: event.askTitle,
      decision: event.decision,
      by: event.by,
      ...(event.rationale ? { rationale: event.rationale } : {}),
    });
    record.settled.set(input.askTitle, "answered");
    return event;
  }

  rejectAsk(
    threadId: string,
    input: { askTitle: string; reason: string; by: "parent" | "user" },
  ): void {
    const record = this.require(threadId);
    this.requireOpenAsk(record, input.askTitle);
    if (input.reason.trim() === "") {
      throw new HarnessError("invalid rejection: reason must not be empty", "crew_ask_rejected");
    }
    this.appendParent(record, {
      type: "crew_ask_rejected",
      threadId,
      askTitle: input.askTitle,
      reason: input.reason,
      by: input.by,
    });
    record.settled.set(input.askTitle, "rejected");
  }

  escalateAsk(
    threadId: string,
    input: { askTitle: string; reason: string; by: "parent" | "user" },
  ): void {
    const record = this.require(threadId);
    this.requireOpenAsk(record, input.askTitle);
    if (input.reason.trim() === "") {
      throw new HarnessError("invalid escalation: reason must not be empty", "crew_ask_escalated");
    }
    this.appendParent(record, {
      type: "crew_ask_escalated",
      threadId,
      askTitle: input.askTitle,
      reason: input.reason,
      by: input.by,
    });
    record.settled.set(input.askTitle, "escalated");
  }

  /** Throws while any ask is neither answered nor explicitly rejected. */
  assertAsksSettled(threadId: string): void {
    const pending = this.pendingAsks(threadId);
    if (pending.length > 0) {
      throw new HarnessError(
        `unresolved asks: ${pending.map((ask) => ask.title).join("; ")}; answer or reject each explicitly`,
        "crew_ask_unresolved",
      );
    }
  }

  claimOwner(threadId: string, claimant: string): CrewOwnerState {
    const record = this.require(threadId);
    const previous = record.owner.owner;
    const next = claimOwnership(record.owner, claimant);
    if (next !== record.owner) {
      this.appendParent(record, {
        type: "crew_owner_changed",
        threadId,
        ...(previous ? { from: previous } : {}),
        to: claimant,
        by: claimant,
        reason: "claimed",
      });
      record.owner = next;
    }
    return record.owner;
  }

  transferOwner(threadId: string, from: string, to: string): CrewOwnerState {
    const record = this.require(threadId);
    const next = transferOwnership({ state: record.owner, from, to });
    this.appendParent(record, {
      type: "crew_owner_changed",
      threadId,
      from,
      to,
      by: from,
      reason: "transferred",
    });
    record.owner = next;
    return record.owner;
  }

  private async runCrew(
    thread: Thread,
    task: CrewTask,
    record: CrewRecord,
    signal?: AbortSignal,
  ): Promise<{ report: CrewReport; failed: boolean }> {
    const config: HarnessConfig = {
      ...this.config,
      workspace: thread.workspace,
      systemPrompt: CREW_SYSTEM_PROMPT,
    };
    const session = this.sessions.create({
      workspace: thread.workspace,
      provider: this.provider.id,
      model: this.provider.model,
      safetyMode: this.config.safety.mode,
      safetySource: this.config.safety.source,
    });
    const tools = createDefaultRegistry({ maxOutputChars: this.config.toolOutputLimit });
    const pool = new SubagentPool({ config, provider: this.provider, sessionStore: this.sessions });
    tools.register(createSpawnSubagentTool({ pool, parentSession: session, depth: 0 }));
    tools.register(createSpawnCrewThreadTool({ crew: this, parentSession: session, crewDepth: 1 }));
    tools.register(createRaiseAskTool((ask) => record.asks.push(ask)));
    const permissions = new PermissionEngine({
      policy: createSafetyPolicy({ mode: config.safety.mode }),
    });
    const agent = new Agent({
      config,
      provider: this.provider,
      tools,
      permissions,
      session,
    });

    const result = await agent.runTurn(renderCrewBrief(task), { ...(signal ? { signal } : {}) });
    if (result.reason !== "completed") {
      return {
        report: failureReport(result.reason, record.asks, result.usage),
        failed: true,
      };
    }
    return {
      report: {
        conclusion: result.text.trim() === "" ? "(crew produced no text)" : result.text.trim(),
        artifacts: [],
        needs_parent: [],
        cost: usageCost(result.usage),
        asks: record.asks,
      },
      failed: false,
    };
  }

  private ensureRecord(threadId: string, parentSession: Session): CrewRecord {
    const existing = this.records.get(threadId);
    if (existing) {
      existing.parentSession = parentSession;
      return existing;
    }
    const record: CrewRecord = {
      threadId,
      parentSession,
      asks: [],
      settled: new Map(),
      owner: { unitId: threadId, owner: defaultOwner(threadId) },
      failed: false,
    };
    this.records.set(threadId, record);
    return record;
  }

  private require(threadId: string): CrewRecord {
    const record = this.records.get(threadId);
    if (!record) throw new HarnessError(`unknown crew thread: ${threadId}`, "crew_unknown_thread");
    return record;
  }

  private requireOpenAsk(record: CrewRecord, askTitle: string): void {
    const ask = record.asks.find((item) => item.title === askTitle);
    if (!ask) throw new HarnessError(`unknown ask: ${askTitle}`, "crew_unknown_ask");
    if (record.settled.has(askTitle)) {
      throw new HarnessError(`ask already settled: ${askTitle}`, "crew_ask_settled");
    }
  }

  private appendParent(record: CrewRecord, event: SessionEventInput): void {
    if (!record.parentSession) {
      throw new HarnessError(
        `crew ${record.threadId} has no parent session to record the decision in`,
        "crew_decision",
      );
    }
    record.parentSession.append(event);
  }
}

function defaultOwner(threadId: string): string {
  return `crew:${threadId}`;
}

function toThreadTask(task: CrewTask): Task {
  return {
    goal: task.goal,
    completionCriteria: task.done_criteria,
    boundaries: task.scope_out,
    prerequisites: task.context_files,
  };
}

function failureReport(
  reason: string,
  asks: CrewAsk[],
  usage?: Usage,
): CrewReport {
  const detail = reason.trim() === "" ? "unknown error" : reason;
  return {
    conclusion: `crew thread failed: ${detail}`,
    artifacts: [],
    needs_parent: [detail],
    cost: usageCost(usage),
    asks,
  };
}

function usageCost(usage: Usage | undefined): CrewCost {
  return {
    inputTokens: usage?.inputTokens ?? 0,
    outputTokens: usage?.outputTokens ?? 0,
  };
}

function normalizeDepth(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 4) {
    throw new HarnessError(`invalid crew depth: ${value}`, "crew_options");
  }
  return value;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}
