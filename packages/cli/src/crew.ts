import { CrewRuntime, ThreadRuntime, loadConfig, type CrewTaskInput } from "@harness/core";
import { createProvider } from "./runtime.js";

export const CREW_USAGE = [
  "crew commands:",
  '  harness crew new "<task>" [--cwd <dir>]   run one crew thread and print its Report',
  "",
].join("\n");

export async function runCrewCommand(argv: string[]): Promise<number> {
  const [action, ...rest] = argv;
  if (action === undefined || action === "help" || action === "--help") {
    process.stdout.write(CREW_USAGE);
    return action === undefined ? 2 : 0;
  }
  if (action !== "new") {
    process.stderr.write(`error: unknown crew action ${action}\n\n${CREW_USAGE}`);
    return 2;
  }

  let cwd: string | undefined;
  const words: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index]!;
    if (token === "--cwd") {
      cwd = rest[index + 1];
      index += 1;
    } else if (token.startsWith("--cwd=")) {
      cwd = token.slice("--cwd=".length);
    } else {
      words.push(token);
    }
  }
  const goal = words.join(" ").trim();
  if (goal === "") {
    process.stderr.write('error: crew new requires a task, e.g. harness crew new "summarize the repo"\n');
    return 2;
  }

  const config = loadConfig({ ...(cwd ? { workspace: cwd } : {}) });
  const { provider, notice } = createProvider(config);
  if (notice) process.stderr.write(`${notice}\n`);
  process.stdout.write(`provider ${provider.id} (${provider.model})\n`);

  const runtime = new ThreadRuntime({ workspaceRoot: config.workspace });
  const crew = new CrewRuntime({ runtime, config, provider });
  const task: CrewTaskInput = {
    goal,
    done_criteria: ["`harness crew new` 输出包含 Report 结论"],
  };
  const result = await crew.spawn({ task });

  const report = result.report;
  process.stdout.write(
    [
      `thread      ${result.threadId}`,
      `status      ${result.failed ? "failed" : "idle"}`,
      `conclusion  ${report.conclusion}`,
      `artifacts   ${report.artifacts.length > 0 ? report.artifacts.join(", ") : "(none)"}`,
      `needs       ${report.needs_parent.length > 0 ? report.needs_parent.join("; ") : "(none)"}`,
      `asks        ${report.asks.length}`,
      `cost        in=${report.cost.inputTokens} out=${report.cost.outputTokens}`,
      "",
    ].join("\n"),
  );
  return result.failed ? 1 : 0;
}
