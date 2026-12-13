import { join } from "node:path";
import {
  AutomationStore,
  Scheduler,
  ThreadRuntime,
  describeSpec,
  loadConfig,
  parseDaily,
  parseInterval,
  type AutomationSpec,
  type HarnessConfig,
} from "@harness/core";
import { createProvider } from "./runtime.js";

export const AUTO_USAGE = [
  "automation commands:",
  '  harness auto add "<prompt>" --every 30m | --daily 09:00+08:00 [--cwd <dir>]',
  "  harness auto list",
  "  harness auto remove <id>",
  "  harness auto pause <id>",
  "  harness auto resume <id>",
  "  harness auto tick                  fire due automations now",
  "",
  "  State lives in .harness/automations.json; events in .harness/automations.events.jsonl.",
  "",
].join("\n");

export async function runAutoCommand(argv: string[]): Promise<number> {
  const [action, ...rest] = argv;
  if (action === undefined || action === "help" || action === "--help") {
    process.stdout.write(AUTO_USAGE);
    return action === undefined ? 2 : 0;
  }

  let cwd: string | undefined;
  const words: string[] = [];
  let every: string | undefined;
  let daily: string | undefined;
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!;
    if (token === "--cwd") cwd = rest[(index += 1)];
    else if (token.startsWith("--cwd=")) cwd = token.slice("--cwd=".length);
    else if (token === "--every") every = rest[(index += 1)];
    else if (token.startsWith("--every=")) every = token.slice("--every=".length);
    else if (token === "--daily") daily = rest[(index += 1)];
    else if (token.startsWith("--daily=")) daily = token.slice("--daily=".length);
    else words.push(token);
  }

  const config = loadConfig({ ...(cwd ? { workspace: cwd } : {}) });
  const store = new AutomationStore(join(config.workspace, ".harness", "automations.json"));
  const scheduler = createScheduler(config, store);

  switch (action) {
    case "add": {
      const prompt = words.join(" ").trim();
      if (prompt === "") {
        process.stderr.write('error: auto add requires a prompt, e.g. harness auto add "summarize the repo" --every 30m\n');
        return 2;
      }
      if ((every === undefined) === (daily === undefined)) {
        process.stderr.write("error: auto add needs exactly one of --every or --daily\n");
        return 2;
      }
      let spec: AutomationSpec;
      try {
        spec = every !== undefined ? parseInterval(every) : parseDaily(daily!);
      } catch (error) {
        process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
        return 2;
      }
      const record = scheduler.add({ prompt, spec });
      process.stdout.write(`${record.id}  ${describeSpec(record.spec)}  next ${record.nextRunAt}\n`);
      return 0;
    }
    case "list": {
      const records = scheduler.list();
      if (records.length === 0) {
        process.stdout.write("(no automations)\n");
        return 0;
      }
      for (const record of records) {
        process.stdout.write(
          [
            record.id,
            record.enabled ? "enabled " : "paused  ",
            describeSpec(record.spec).padEnd(16),
            `next ${record.nextRunAt}`,
            record.lastRunAt ? `last ${record.lastRunAt}` : "last (never)",
            record.runningSince ? `running since ${record.runningSince}` : "",
          ]
            .filter((part) => part !== "")
            .join("  ") + "\n",
        );
      }
      return 0;
    }
    case "remove": {
      const id = words[0];
      if (!id) {
        process.stderr.write("error: auto remove requires an id\n");
        return 2;
      }
      const removed = scheduler.remove(id);
      process.stdout.write(removed ? `removed ${id}\n` : `no such automation: ${id}\n`);
      return removed ? 0 : 1;
    }
    case "pause":
    case "resume": {
      const id = words[0];
      if (!id) {
        process.stderr.write(`error: auto ${action} requires an id\n`);
        return 2;
      }
      const record = scheduler.setEnabled(id, action === "resume");
      process.stdout.write(`${record.id} ${record.enabled ? "enabled" : "paused"}\n`);
      return 0;
    }
    case "tick": {
      const result = scheduler.tick();
      await scheduler.whenIdle();
      process.stdout.write(
        `fired ${result.fired.length}, skipped ${result.skipped.length}, caught up ${result.caughtUp.length}\n`,
      );
      for (const event of scheduler.events().slice(-10)) {
        process.stdout.write(`${event.at} ${event.type} ${event.id}\n`);
      }
      return 0;
    }
    default:
      process.stderr.write(`error: unknown auto action ${action}\n\n${AUTO_USAGE}`);
      return 2;
  }
}

function createScheduler(config: HarnessConfig, store: AutomationStore): Scheduler {
  const { provider, notice } = createProvider(config);
  if (notice) process.stderr.write(`${notice}\n`);
  return new Scheduler({
    store,
    runtime: new ThreadRuntime({ workspaceRoot: config.workspace }),
    config,
    provider,
  });
}
