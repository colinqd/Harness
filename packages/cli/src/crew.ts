import { CrewRuntime, ThreadRuntime, describeUntracked, formatCost, type CrewTaskInput } from "@harness/core";
import { EXIT, writeJsonLine } from "./exit.js";
import { setupProvider } from "./runtime.js";

export const CREW_USAGE = [
  "crew commands:",
  '  harness crew new "<task>" [--cwd <dir>] [--workspace <dir>]   run one crew thread',
  "",
].join("\n");

export interface CrewCommandDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

export async function runCrewCommand(argv: string[], deps: CrewCommandDeps = {}): Promise<number> {
  const [action, ...rest] = argv;
  const json = rest.includes("--json");
  if (action === undefined || action === "help" || action === "--help") {
    process.stdout.write(CREW_USAGE);
    return action === undefined ? 2 : 0;
  }
  if (action !== "new") {
    process.stderr.write(`error: unknown crew action ${action}\n\n${CREW_USAGE}`);
    return 2;
  }

  let cwd: string | undefined;
  let model: string | undefined;
  let workspace: string | undefined;
  const words: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!;
    if (token === "--json") {
      continue;
    }
    if (token === "--cwd") {
      cwd = rest[index + 1];
      index += 1;
    } else if (token.startsWith("--cwd=")) {
      cwd = token.slice("--cwd=".length);
    } else if (token === "--model") {
      model = rest[index + 1];
      index += 1;
    } else if (token.startsWith("--model=")) {
      model = token.slice("--model=".length);
    } else if (token === "--workspace") {
      workspace = rest[index + 1];
      index += 1;
    } else if (token.startsWith("--workspace=")) {
      workspace = token.slice("--workspace=".length);
    } else {
      words.push(token);
    }
  }
  const goal = words.join(" ").trim();
  if (goal === "") {
    process.stderr.write('error: crew new requires a task, e.g. harness crew new "summarize the repo"\n');
    return 2;
  }

  const setup = await setupProvider({
    ...(cwd ? { workspace: cwd } : {}),
    ...(model ? { model } : {}),
    ...(deps.env ? { env: deps.env } : {}),
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });
  const config = setup.config;
  const provider = setup.provider;
  if (!json) process.stdout.write(`provider ${provider.id} (${provider.model})\n`);

  const runtime = new ThreadRuntime({
    workspaceRoot: config.workspace,
    approvalPolicy: config.approvalPolicy,
    sessionDir: config.sessionDir,
  });
  const crew = new CrewRuntime({ runtime, config, provider });
  const task: CrewTaskInput = {
    goal,
    done_criteria: ["`harness crew new` 输出包含 Report 结论"],
  };
  const result = await crew.spawn({ task, ...(workspace ? { workspace } : {}) });
  const spawned = runtime.getThread(result.threadId);
  if (!workspace && spawned.workspaceKind === "directory") {
    process.stderr.write(
      `[harness] 当前目录不是 git 仓库，线程工作区为空：${spawned.workspace}（用 --workspace <dir> 指定目录）\n`,
    );
  }

  const report = result.report;
  if (json) {
    writeJsonLine({
      threadId: result.threadId,
      status: result.failed ? "failed" : "idle",
      failed: result.failed,
      workspace: spawned.workspace,
      workspaceKind: spawned.workspaceKind,
      conclusion: report.conclusion,
      artifacts: report.artifacts,
      needs: report.needs_parent,
      asks: report.asks.length,
      cost: report.cost,
      costText: formatCost(report.cost),
    });
    return result.failed ? EXIT.task : EXIT.ok;
  }
  const dirty = spawned.events.filter((event) => event.type === "workspace_dirty");
  process.stdout.write(
    [
      `thread      ${result.threadId}`,
      `status      ${result.failed ? "failed" : "idle"}`,
      `conclusion  ${report.conclusion}`,
      `artifacts   ${report.artifacts.length > 0 ? report.artifacts.join(", ") : "(none)"}`,
      `needs       ${report.needs_parent.length > 0 ? report.needs_parent.join("; ") : "(none)"}`,
      `asks        ${report.asks.length}`,
      `cost        ${formatCost(report.cost)}`,
      "",
    ].join("\n"),
  );
  return result.failed ? EXIT.task : EXIT.ok;
}
