import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ThreadRuntime,
  formatCost,
  isScratchPath,
  loadPricing,
  matchesAllowedPath,
  surprisingFiles,
  costOf,
  SessionStore,
  renderTask,
  sumCosts,
  type HarnessConfig,
  type Provider,
  type TaskInput,
  type Task as TaskType,
  type Thread,
  type ThreadEvent,
  type ThreadRunner,
} from "@harness/core";
import { writeJsonLine, type ExitCode } from "./exit.js";
import { createAgent, setupProvider } from "./runtime.js";
import { loadConfig } from "@harness/core";
import { toRow } from "./web/board.js";

/**
 * "本次留下 N 个未跟踪文件" for a finished run: printed, never acted on. Deleting
 * what an agent wrote is a destructive act nobody asked for, so the closing
 * output reports it and stops there.
 */
/**
 * Files that will ride into the merge unless somebody deals with them: scratch
 * names, shell-written files, and anything outside allowedPaths. Reported, never
 * deleted - a merge is the last moment this is cheap to fix.
 */
export function workspaceDirtyHint(
  events: readonly ThreadEvent[],
  allowedPaths: readonly string[] = [],
): string | undefined {
  const files = events.filter((event) => event.type === "workspace_dirty").flatMap((event) => event.files);
  const risky = files.filter(
    (file) =>
      file.origin === "shell" ||
      file.origin === "unknown" ||
      isScratchPath(file.path) ||
      (allowedPaths.length > 0 && !matchesAllowedPath(file.path, allowedPaths)),
  );
  if (risky.length === 0) return undefined;
  return "hint: these files will be merged too — move scratch files under .harness/tmp/ or delete them before merging";
}

export function workspaceDirtyLine(events: readonly ThreadEvent[]): string | undefined {
  const files = events.filter((event) => event.type === "workspace_dirty").flatMap((event) => event.files);
  if (files.length === 0) return undefined;
  const written = files.filter((file) => file.origin === "write" || file.origin === "edit");
  const surprising = surprisingFiles(files);
  const list = (items: typeof files) => items.map((file) => `${file.path} (${file.bytes} B)`).join("、");
  const parts: string[] = [];
  if (written.length > 0) parts.push(`${written.length} 个由 write/edit 工具创建，未提交：${list(written)}`);
  if (surprising.length > 0) {
    const text = `${surprising.length} 个不是文件工具写的（shell 或其他）：${list(surprising)}`;
    // Yellow, because these are the ones worth looking at; plain when piped.
    parts.push(process.stdout.isTTY ? `\u001b[33m${text}\u001b[39m` : text);
  }
  return `dirty    本次留下 ${files.length} 个未跟踪文件：${parts.join("；")}`;
}

export const THREAD_USAGE = [
  "thread commands:",
  '  harness thread new "<task>" [--model <id>] [--cwd <dir>]   create and run a thread',
  '  harness thread send <id> "..."    send a message (wakes a waiting thread)',
  "  harness threads                  list threads, status and cost",
  "  harness thread logs <id>         print the thread JSONL event log",
  "  harness thread cancel <id>       abort a running or queued thread",
  "  harness thread rm <id>           delete the thread record and its workspace",
  "",
  "  A new thread worktrees the current git checkout (branch harness/<id>) so it",
  "  sees the repository; outside a repo the workspace stays empty. --workspace",
  "  <dir> points the thread at an existing directory instead.",
  "",
].join("\n");

export interface ThreadCommandDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

export async function runThreadCommand(argv: string[], deps: ThreadCommandDeps = {}): Promise<number> {
  const [action, ...rest] = argv;
  if (action === undefined || action === "help") {
    process.stdout.write(THREAD_USAGE);
    return action === undefined ? 2 : 0;
  }

  const flags = parseThreadFlags(rest);
  if (flags.error) {
    process.stderr.write(`error: ${flags.error}\n\n${THREAD_USAGE}`);
    return 2;
  }

  // The thread log records who answers ask-level calls: read it from the same
  // env/config chain the CLI uses, before any thread exists.
  const runtimeConfig = loadConfig(
    { ...(flags.cwd ? { workspace: flags.cwd } : {}) },
    deps.env ?? process.env,
  );
  const runtime = new ThreadRuntime({
    workspaceRoot: resolve(flags.cwd ?? process.cwd()),
    maxConcurrent: concurrencyFromEnv(),
    approvalPolicy: runtimeConfig.approvalPolicy,
    sessionDir: runtimeConfig.sessionDir,
  });

  switch (action) {
    case "new": {
      const goal = flags.words.join(" ").trim();
      if (goal === "") {
        process.stderr.write('error: thread new requires a task, e.g. harness thread new "summarize the repo"\n');
        return 2;
      }
      const setup = await setupProvider({
        ...(flags.model ? { model: flags.model } : {}),
        ...(flags.cwd ? { workspace: flags.cwd } : {}),
        ...(deps.env ? { env: deps.env } : {}),
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      });
      const task: TaskInput = {
        goal,
        completionCriteria: ["return one conclusion"],
        boundaries: [],
        prerequisites: [],
      };
      const thread = runtime.createThread({
        title: goal,
        task,
        model: setup.model,
        ...(flags.workspace ? { workspace: flags.workspace } : {}),
        runner: conversationRunner(setup.provider, setup.config),
      });
      const fallback = runtime.getThread(thread.id).events.find((event) => event.type === "workspace_fallback");
      if (fallback) {
        process.stderr.write(
          `[harness] 工作区退化：git worktree 失败，改用空目录 ${fallback.path}\n  ${fallback.reason}\n`,
        );
      } else if (!flags.workspace && thread.workspaceKind === "directory") {
        process.stderr.write(
          `[harness] 当前目录不是 git 仓库，线程工作区为空：${thread.workspace}（用 --workspace <dir> 指定目录）\n`,
        );
      }
      await runtime.whenIdle();
      const status = runtime.getStatus(thread.id);
      const report = runtime.reportFor(thread.id);
      const events = runtime.getThread(thread.id).events;
      const failure = events.find((event) => event.type === "failure");
      const dirtyLine = workspaceDirtyLine(events);
      const dirtyHint = workspaceDirtyHint(events, runtimeConfig.allowedPaths);
      process.stdout.write(
        [
          `thread   ${status.id}`,
          `status   ${status.status}`,
          `workspace ${status.workspace}`,
          `log      ${status.eventLogPath}`,
          ...(failure ? [`error    ${failure.error}`] : []),
          ...(report ? [`report   ${report.conclusion}`, `cost     ${formatCost(status.cost)}`] : []),
          ...(dirtyLine === undefined ? [] : [dirtyLine]),
          ...(dirtyHint === undefined ? [] : [dirtyHint]),
          "",
        ].join("\n"),
      );
      return status.status === "failed" ? 1 : 0;
    }
    case "send": {
      const id = flags.words[0];
      const text = flags.words.slice(1).join(" ").trim();
      if (!id || text === "") {
        process.stderr.write('error: thread send requires <id> and a message\n');
        return 2;
      }
      // A waiting thread (a fork, or one that stopped to ask) only moves if somebody
      // runs it: appending the message and stopping left it waiting forever.
      const setup = await setupProvider({
        ...(flags.model ? { model: flags.model } : {}),
        ...(flags.cwd ? { workspace: flags.cwd } : {}),
        ...(deps.env ? { env: deps.env } : {}),
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      });
      runtime.sendMessage(id, text, "user");
      try {
        // run() is the honest gate: it knows whether this runtime already has the
        // thread in flight, which the log alone cannot say.
        runtime.run(id, conversationRunner(setup.provider, setup.config));
      } catch (error) {
        if (error instanceof Error && /already running/.test(error.message)) {
          process.stdout.write(`thread ${id} (still running; the message is queued)\n`);
          return 0;
        }
        throw error;
      }
      await runtime.whenIdle();
      const status = runtime.getStatus(id);
      const events = runtime.getThread(id).events;
      const failure = events.find((event) => event.type === "failure");
      const report = runtime.reportFor(id);
      const dirtyLine = workspaceDirtyLine(events);
      const dirtyHint = workspaceDirtyHint(events, runtimeConfig.allowedPaths);
      process.stdout.write(
        [
          `thread   ${status.id}`,
          `status   ${status.status}`,
          ...(failure ? [`error    ${failure.error}`] : []),
          ...(report ? [`report   ${report.conclusion}`, `cost     ${formatCost(status.cost)}`] : []),
          ...(dirtyLine === undefined ? [] : [dirtyLine]),
          ...(dirtyHint === undefined ? [] : [dirtyHint]),
          "",
        ].join("\n"),
      );
      return status.status === "failed" ? 1 : 0;
    }
    case "logs": {
      const id = flags.words[0];
      if (!id) {
        process.stderr.write("error: thread logs requires <id>\n");
        return 2;
      }
      const thread = runtime.getThread(id);
      process.stdout.write(readFileSync(thread.path, "utf8"));
      return 0;
    }
    case "rm":
    case "remove": {
      const id = flags.words[0];
      if (!id) {
        process.stderr.write("error: thread rm requires <id>\n");
        return 2;
      }
      const removal = runtime.remove(id);
      process.stdout.write(
        [
          `thread   ${removal.id} removed`,
          `workspace ${removal.workspace} (${removal.workspaceKind})`,
          ...(removal.leftover ? [`leftover ${removal.leftover} (git refused to remove it; delete it manually)`] : []),
          "",
        ].join("\n"),
      );
      return 0;
    }
    case "cancel": {
      const id = flags.words[0];
      if (!id) {
        process.stderr.write("error: thread cancel requires <id>\n");
        return 2;
      }
      const status = runtime.cancel(id);
      process.stdout.write(`thread ${status.id} status ${status.status}\n`);
      return 0;
    }
    case "list":
    case "ls": {
      const threads = runtime.listThreads();
      if (threads.length === 0) {
        process.stdout.write("no threads\n");
        return 0;
      }
      // Only top-level threads are summed: a parent already includes its children.
      const total = sumCosts(threads.filter((thread) => !thread.parentId).map((thread) => thread.cost));
      if (flags.json) {
        writeJsonLine({
          threads: threads.map(toRow),
          total: { cost: total, text: formatCost(total) },
        });
        return 0;
      }
      const lines = threads.map((thread) => {
        const parent = thread.parentId ? ` parent=${thread.parentId}` : "";
        return `${thread.id}  ${thread.status.padEnd(7)}  ${formatCost(thread.cost)}  ${thread.title}${parent}`;
      });
      process.stdout.write(`${lines.join("\n")}\n\ntotal  ${formatCost(total)}\n`);
      return 0;
    }
    default:
      process.stderr.write(`error: unknown thread command: ${action}\n\n${THREAD_USAGE}`);
      return 2;
  }
}

interface ThreadFlags {
  words: string[];
  json: boolean;
  model?: string;
  cwd?: string;
  workspace?: string;
  error?: string;
}

function parseThreadFlags(argv: string[]): ThreadFlags {
  const flags: ThreadFlags = { words: [], json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--json") {
      flags.json = true;
      continue;
    }
    const take = (): string | undefined => (token.includes("=") ? token.slice(token.indexOf("=") + 1) : argv[(index += 1)]);
    if (token === "--model" || token.startsWith("--model=")) {
      const value = take();
      if (!value) flags.error = "--model requires a model id";
      else flags.model = value;
    } else if (token === "--cwd" || token.startsWith("--cwd=")) {
      const value = take();
      if (!value) flags.error = "--cwd requires a path";
      else flags.cwd = value;
    } else if (token === "--workspace" || token.startsWith("--workspace=")) {
      const value = take();
      if (!value) flags.error = "--workspace requires a path";
      else flags.workspace = value;
    } else if (token.startsWith("-")) {
      flags.error = `unknown option: ${token}`;
    } else {
      flags.words.push(token);
    }
  }
  return flags;
}

/**
 * What this turn should answer: the newest message a person (or parent) sent, and
 * the Task only when nobody has said anything yet.
 *
 * `thread send` used to re-run the original task, so a follow-up question produced
 * the same answer again - the new message was only appended to the log.
 */
export function turnPrompt(thread: Thread, task: TaskInput | undefined): string {
  const messages = thread.events.filter(
    (event): event is Extract<ThreadEvent, { type: "message" }> =>
      event.type === "message" && (event.from === "user" || event.from === "parent"),
  );
  const last = messages.at(-1);
  if (last) return last.text;
  if (task) return renderTask(task as never);
  return "(no task and no message)";
}

/**
 * A thread runner that holds a conversation: one session per thread, so the second
 * turn sees the first one's exchange, tools included.
 */
export function conversationRunner(provider: Provider, config: HarnessConfig): ThreadRunner {
  return async (thread, task, signal) => {
    const sessions = new SessionStore(config.sessionDir);
    const sessionId = `sess-${thread.id}`;
    let session;
    try {
      session = sessions.resume(sessionId);
    } catch {
      session = sessions.create({
        id: sessionId,
        workspace: thread.workspace,
        provider: provider.id,
        model: provider.model,
        safetyMode: config.safety.mode,
        safetySource: config.safety.source,
      });
    }
    const before = session.usage();
    const agent = createAgent({
      config: { ...config, workspace: thread.workspace },
      provider,
      session,
    });
    const result = await agent.runTurn(turnPrompt(thread, task), { ...(signal ? { signal } : {}) });
    const after = session.usage();
    const usage = {
      inputTokens: Math.max(0, after.inputTokens - before.inputTokens),
      outputTokens: Math.max(0, after.outputTokens - before.outputTokens),
      cacheReadTokens: Math.max(0, (after.cacheReadTokens ?? 0) - (before.cacheReadTokens ?? 0)),
    };
    const pricing = loadPricing(config.workspace);
    const cost = costOf(usage, provider.model, pricing);
    // One provider_usage per turn: the thread's cost is the sum of its turns.
    thread.append({ type: "provider_usage", usage, model: provider.model, cost });
    const conclusion = result.text.trim();
    return {
      conclusion: conclusion.length > 0 ? conclusion : `(the turn ended without a reply: ${result.reason})`,
      cost,
    };
  };
}

function concurrencyFromEnv(): number {
  const raw = process.env.HARNESS_THREAD_CONCURRENCY;
  if (!raw) return 3;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 64 ? parsed : 3;
}
