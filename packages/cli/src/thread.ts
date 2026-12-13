import { readFileSync } from "node:fs";
import {
  CHILD_SYSTEM_PROMPT,
  ThreadRuntime,
  formatCost,
  loadConfig,
  loadPricing,
  costOf,
  renderTask,
  sumCosts,
  type HarnessConfig,
  type Provider,
  type TaskInput,
  type ThreadRunner,
} from "@harness/core";
import { createProvider } from "./runtime.js";

export const THREAD_USAGE = [
  "thread commands:",
  '  harness thread new "<task>"       create and run a thread',
  '  harness thread send <id> "..."    send a message (wakes a waiting thread)',
  "  harness threads                  list threads, status and cost",
  "  harness thread logs <id>         print the thread JSONL event log",
  "  harness thread cancel <id>       abort a running or queued thread",
  "",
].join("\n");

export async function runThreadCommand(argv: string[]): Promise<number> {
  const [action, ...rest] = argv;
  if (action === undefined || action === "help") {
    process.stdout.write(THREAD_USAGE);
    return action === undefined ? 2 : 0;
  }

  const config = loadConfig();
  const { provider, notice } = createProvider(config);
  if (notice) process.stderr.write(`${notice}\n`);

  const runtime = new ThreadRuntime({
    workspaceRoot: config.workspace,
    maxConcurrent: concurrencyFromEnv(),
  });

  switch (action) {
    case "new": {
      const goal = rest.join(" ").trim();
      if (goal === "") {
        process.stderr.write('error: thread new requires a task, e.g. harness thread new "summarize the repo"\n');
        return 2;
      }
      const task: TaskInput = {
        goal,
        completionCriteria: ["return one conclusion"],
        boundaries: [],
        prerequisites: [],
      };
      const thread = runtime.createThread({ title: goal, task, runner: providerRunner(provider, config) });
      await runtime.whenIdle();
      const status = runtime.getStatus(thread.id);
      const report = runtime.reportFor(thread.id);
      process.stdout.write(
        [
          `thread   ${status.id}`,
          `status   ${status.status}`,
          `workspace ${status.workspace}`,
          `log      ${status.eventLogPath}`,
          ...(report ? [`report   ${report.conclusion}`, `cost     ${formatCost(status.cost)}`] : []),
          "",
        ].join("\n"),
      );
      return status.status === "failed" ? 1 : 0;
    }
    case "send": {
      const id = rest[0];
      const text = rest.slice(1).join(" ").trim();
      if (!id || text === "") {
        process.stderr.write('error: thread send requires <id> and a message\n');
        return 2;
      }
      const status = runtime.sendMessage(id, text, "user");
      process.stdout.write(`thread ${status.id} status ${status.status}\n`);
      return 0;
    }
    case "logs": {
      const id = rest[0];
      if (!id) {
        process.stderr.write("error: thread logs requires <id>\n");
        return 2;
      }
      const thread = runtime.getThread(id);
      process.stdout.write(readFileSync(thread.path, "utf8"));
      return 0;
    }
    case "cancel": {
      const id = rest[0];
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
      const lines = threads.map((thread) => {
        const parent = thread.parentId ? ` parent=${thread.parentId}` : "";
        return `${thread.id}  ${thread.status.padEnd(7)}  ${formatCost(thread.cost)}  ${thread.title}${parent}`;
      });
      // Only top-level threads are summed: a parent already includes its children.
      const total = sumCosts(threads.filter((thread) => !thread.parentId).map((thread) => thread.cost));
      process.stdout.write(`${lines.join("\n")}\n\ntotal  ${formatCost(total)}\n`);
      return 0;
    }
    default:
      process.stderr.write(`error: unknown thread command: ${action}\n\n${THREAD_USAGE}`);
      return 2;
  }
}

function providerRunner(provider: Provider, config: HarnessConfig): ThreadRunner {
  return async (thread, task, signal) => {
    if (!task) {
      return { conclusion: "(child received no Task)", artifacts: [], asks: [], notes: [] };
    }
    const completion = await provider.complete({
      system: CHILD_SYSTEM_PROMPT,
      messages: [{ role: "user", content: renderTask(task) }],
      tools: [],
      ...(signal ? { signal } : {}),
    });
    const text = completion.message.content
      .filter((block) => block.type === "text")
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("\n")
      .trim();
    const pricing = loadPricing(config.workspace);
    const cost = costOf(completion.usage, provider.model, pricing);
    thread.append({ type: "provider_usage", usage: completion.usage ?? { inputTokens: 0, outputTokens: 0 }, model: provider.model, cost });
    return {
      conclusion: text.length > 0 ? text : "(child produced no text)",
      artifacts: [thread.workspace],
      asks: [],
      cost,
      notes: [],
    };
  };
}

function concurrencyFromEnv(): number {
  const raw = process.env.HARNESS_THREAD_CONCURRENCY;
  if (!raw) return 3;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 64 ? parsed : 3;
}
