import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AutomationDaemon,
  AutomationStore,
  Scheduler,
  ThreadRuntime,
  describeSpec,
  formatCost,
  generateService,
  loadConfig,
  parseDaily,
  parseInterval,
  pidAlive,
  type Provider,
  readDaemonLock,
  type AutomationSpec,
  type HarnessConfig,
} from "@harness/core";
import { writeJsonLine } from "./exit.js";
import { setupProvider } from "./runtime.js";
import { readAutomations } from "./web/board.js";

export const AUTO_USAGE = [
  "automation commands:",
  '  harness auto add "<prompt>" --every 30m | --daily 09:00+08:00 [--cwd <dir>]',
  "  harness auto list",
  "  harness auto remove <id>",
  "  harness auto pause <id>",
  "  harness auto resume <id>",
  "  harness auto tick                  fire due automations now",
  "  harness auto daemon [--interval 30s]  run tick in a loop until SIGINT/SIGTERM",
  "  harness auto status                daemon state + each automation's next/last run",
  '  harness auto install-service [--print] [--write <path>] [--force] [--interval 30s]',
  "                                     print (default) or write a systemd/launchd/schtasks",
  "                                     definition; never installs it for you",
  "",
  "  State lives in .harness/automations.json; events in .harness/automations.events.jsonl.",
  "",
].join("\n");

export async function runAutoCommand(argv: string[]): Promise<number> {
  const [action, ...rest] = argv;
  const json = rest.includes("--json");
  if (action === undefined || action === "help" || action === "--help") {
    process.stdout.write(AUTO_USAGE);
    return action === undefined ? 2 : 0;
  }

  let cwd: string | undefined;
  const words: string[] = [];
  let every: string | undefined;
  let daily: string | undefined;
  let intervalArg: string | undefined;
  let model: string | undefined;
  let writePath: string | undefined;
  let force = false;
  let printService = false;
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!;
    if (token === "--json") continue;
    if (token === "--cwd") cwd = rest[(index += 1)];
    else if (token.startsWith("--cwd=")) cwd = token.slice("--cwd=".length);
    else if (token === "--every") every = rest[(index += 1)];
    else if (token.startsWith("--every=")) every = token.slice("--every=".length);
    else if (token === "--daily") daily = rest[(index += 1)];
    else if (token === "--interval") intervalArg = rest[(index += 1)];
    else if (token.startsWith("--interval=")) intervalArg = token.slice("--interval=".length);
    else if (token === "--model") model = rest[(index += 1)];
    else if (token.startsWith("--model=")) model = token.slice("--model=".length);
    else if (token === "--print") printService = true;
    else if (token === "--write") writePath = rest[(index += 1)];
    else if (token.startsWith("--write=")) writePath = token.slice("--write=".length);
    else if (token === "--force") force = true;
    else if (token.startsWith("--daily=")) daily = token.slice("--daily=".length);
    else words.push(token);
  }

  const baseConfig = loadConfig({ ...(cwd ? { workspace: cwd } : {}) });
  const store = new AutomationStore(join(baseConfig.workspace, ".harness", "automations.json"));
  // Automation runs need a real model, so the shared setup runs here too. It costs
  // one /models probe per process (cached), never per automation.
  const manager = new Scheduler({
    store,
    runtime: new ThreadRuntime({
      workspaceRoot: baseConfig.workspace,
      approvalPolicy: baseConfig.approvalPolicy,
    }),
    config: baseConfig,
  });
  const schedulerFor = async (): Promise<Scheduler> => {
    const setup = await setupProvider({
      ...(cwd ? { workspace: cwd } : {}),
      ...(model ? { model } : {}),
    });
    return createScheduler(setup.config, store, setup.provider);
  };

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
      const record = manager.add({ prompt, spec });
      process.stdout.write(`${record.id}  ${describeSpec(record.spec)}  next ${record.nextRunAt}\n`);
      return 0;
    }
    case "list": {
      const records = manager.list();
      if (json) {
        writeJsonLine({ automations: readAutomations(baseConfig.workspace) });
        return 0;
      }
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
            record.lastRunCost ? `cost ${formatCost(record.lastRunCost)}` : "",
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
      const removed = manager.remove(id);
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
      const record = manager.setEnabled(id, action === "resume");
      process.stdout.write(`${record.id} ${record.enabled ? "enabled" : "paused"}\n`);
      return 0;
    }
    case "daemon": {
      const intervalMs = parseIntervalMs(intervalArg ?? "30s");
      const daemon = new AutomationDaemon({
        scheduler: await schedulerFor(),
        stateDir: join(baseConfig.workspace, ".harness"),
        intervalMs,
      });
      const lock = daemon.start();
      process.stdout.write(
        `daemon pid ${lock.pid} started ${lock.startedAt}, every ${intervalMs}ms; log ${daemon.logPath}\n`,
      );
      let stopping = false;
      const shutdown = (): void => {
        if (stopping) return;
        stopping = true;
        process.stdout.write("daemon stopping; waiting for in-flight runs...\n");
        setTimeout(() => process.exit(1), 35_000).unref();
        void daemon.stop().then(() => process.exit(0));
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
      await new Promise<void>(() => {});
      return 0;
    }
    case "status": {
      const lockPath = join(baseConfig.workspace, ".harness", "automations.pid");
      const lock = readDaemonLock(lockPath);
      if (lock && pidAlive(lock.pid)) {
        process.stdout.write(`daemon   running (pid ${lock.pid}, started ${lock.startedAt})\n`);
      } else if (lock) {
        process.stdout.write(`daemon   stale pid ${lock.pid} (started ${lock.startedAt})\n`);
      } else {
        process.stdout.write("daemon   not running\n");
      }
      const records = manager.list();
      if (records.length === 0) {
        process.stdout.write("(no automations)\n");
        return 0;
      }
      for (const record of records) {
        process.stdout.write(
          [
            record.id,
            record.enabled ? "enabled" : "paused",
            describeSpec(record.spec),
            `next ${record.nextRunAt}`,
            record.lastRunAt ? `last ${record.lastRunAt}` : "last (never)",
            record.lastRunCost ? `cost ${formatCost(record.lastRunCost)}` : "cost (unknown)",
            record.runningSince ? `running since ${record.runningSince}` : "idle",
          ].join("  ") + "\n",
        );
      }
      return 0;
    }
    case "install-service": {
      const generated = generateService({
        platform: process.env.HARNESS_SERVICE_PLATFORM ?? process.platform,
        nodePath: process.execPath,
        cliPath: cliEntry(),
        workspace: baseConfig.workspace,
        ...(intervalArg ? { intervalMs: parseIntervalMs(intervalArg) } : {}),
      });
      if (!writePath || printService) {
        process.stdout.write(generated.content);
        if (!writePath) {
          process.stderr.write(
            `\n[harness] ${generated.kind} definition printed only; pass --write <path> to save it (harness never installs it for you)\n`,
          );
        }
      }
      if (writePath) {
        if (existsSync(writePath) && !force) {
          process.stderr.write(`error: ${writePath} already exists; pass --force to overwrite\n`);
          return 1;
        }
        mkdirSync(dirname(resolve(writePath)), { recursive: true });
        writeFileSync(writePath, generated.content, "utf8");
        process.stderr.write(`[harness] wrote ${generated.kind} definition to ${resolve(writePath)}\n`);
      }
      return 0;
    }
    case "tick": {
      const scheduler = await schedulerFor();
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

function parseIntervalMs(value: string): number {
  const match = value.trim().match(/^(d+)s*(ms|s|m|h)?$/i);
  if (!match) {
    throw new Error(`invalid --interval: ${value} (use 30s, 1m or 500ms)`);
  }
  const amount = Number(match[1]);
  const unit = (match[2] ?? "s").toLowerCase();
  const factor = unit === "ms" ? 1 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 1000;
  const ms = amount * factor;
  if (!Number.isFinite(ms) || ms < 50) throw new Error(`invalid --interval: ${value} (minimum 50ms)`);
  return ms;
}

/** The compiled CLI entry next to this module, so the service starts the same binary. */
function cliEntry(): string {
  return fileURLToPath(new URL("./index.js", import.meta.url));
}

function createScheduler(config: HarnessConfig, store: AutomationStore, provider: Provider): Scheduler {
  return new Scheduler({
    store,
    runtime: new ThreadRuntime({
      workspaceRoot: config.workspace,
      approvalPolicy: config.approvalPolicy,
    }),
    config,
    provider,
  });
}
