import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ChangeGate,
  CrewRuntime,
  LocalGateRemote,
  MockProvider,
  OpenAIProvider,
  resolveModel,
  SessionStore,
  ThreadRuntime,
  loadConfig,
} from "@harness/core";

function text(value: string) {
  return { message: { role: "assistant" as const, content: [{ type: "text" as const, text: value }] } };
}

function spawnCall() {
  return {
    message: {
      role: "assistant" as const,
      content: [
        {
          type: "tool_call" as const,
          id: "demo-spawn-1",
          name: "spawn_subagent",
          input: { task: "inspect README.md and list the modules", done_criteria: ["return a conclusion"], max_steps: 4 },
        },
      ],
    },
  };
}

async function main(): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), "harness-demo-"));
  const gitConfig = join(dir, "gitconfig");
  writeFileSync(
    gitConfig,
    ["[user]", "\tname = harness-demo", "\temail = demo@example.com", "[init]", "\tdefaultBranch = main", ""].join("\n"),
  );
  const env = { ...process.env, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: dir, env, encoding: "utf8" }).trim();

  git("init", "-q");
  writeFileSync(join(dir, "README.md"), "# demo\n\none module\n");
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "demo", version: "0.1.0" }, null, 2)}\n`);
  git("add", ".");
  git("commit", "-q", "-m", "base");
  git("checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "feature.txt"), "feature\n");
  git("add", ".");
  git("commit", "-q", "-m", "feature");

  const config = loadConfig({
    workspace: dir,
    sessionDir: join(dir, ".harness", "sessions"),
    safety: { mode: "permissive" },
  });
  const forceMock = process.env.HARNESS_FORCE_MOCK === "1";
  let provider: MockProvider | OpenAIProvider;
  let providerLine: string;
  if (!forceMock && config.apiKey) {
    const resolved = await resolveModel({
      ...(process.env.MODEL ? { envModel: process.env.MODEL } : {}),
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
    });
    provider = new OpenAIProvider({ baseUrl: config.baseUrl, apiKey: config.apiKey, model: resolved.model });
    providerLine = `provider: openai (${resolved.model}, ${resolved.source})`;
  } else {
    provider = new MockProvider({
      turns: [spawnCall(), text("subagent: README describes one module"), text("crew: one module, safe to merge")],
    });
    providerLine = forceMock
      ? "provider: mock (HARNESS_FORCE_MOCK=1)"
      : "provider: mock (no OPENAI_API_KEY; local mock mode)";
  }
  const files = ["README.md", "package.json"];
  for (const name of files) {
    if (!existsSync(join(dir, name))) throw new Error(`demo repo is missing ${name}`);
  }
  console.log(providerLine);
  console.log(`workspace: ${dir} (${files.join(", ")})`);
  const runtime = new ThreadRuntime({ workspaceRoot: dir });
  const crew = new CrewRuntime({ runtime, config, provider });

  const result = await crew.spawn({
    task: {
      goal:
        "First call spawn_subagent with task \"read README.md and package.json and summarize this repository\" " +
        "and done_criteria [\"return a conclusion\"], then read both files yourself and summarize the repository in one sentence.",
      done_criteria: ["`harness demo` 输出包含 Report 结论"],
      scope_out: ["不修改业务代码"],
      context_files: ["README.md", "package.json"],
    },
    workspace: dir,
  });
  console.log(`[1/5] crew thread ${result.threadId} created and finished`);

  const sessions = new SessionStore(config.sessionDir);
  const crewSession = sessions
    .list()
    .map((info) => sessions.resume(info.id))
    .find((session) => session.events.some((event) => event.type === "tool_result" && event.name === "spawn_subagent"));
  const childResult = crewSession?.events.find((event) => event.type === "tool_result" && event.name === "spawn_subagent");
  if (!childResult || childResult.type !== "tool_result") {
    console.error("[2/5] the crew did not call spawn_subagent; no subagent Report exists");
    return 1;
  }
  if (childResult.ok === false) {
    console.error(`[2/5] the subagent failed: ${childResult.content}`);
    return 1;
  }
  console.log("[2/5] crew spawned a subagent and received its Report");

  let childReport: { conclusion?: string } | undefined;
  try {
    childReport = JSON.parse(childResult.content) as { conclusion?: string };
  } catch {
    childReport = undefined;
  }
  if (!childReport?.conclusion || childReport.conclusion.trim() === "") {
    console.error(`[3/5] the subagent Report has no conclusion: ${childResult.content}`);
    return 1;
  }
  console.log(`[3/5] subagent report: ${childReport.conclusion}`);
  console.log(`      crew report: ${result.report.conclusion}`);

  const gateSession = new SessionStore(config.sessionDir).create({
    workspace: dir,
    provider: "mock",
    model: "mock-1",
  });
  const gate = new ChangeGate({
    remote: new LocalGateRemote({ workspace: dir, checks: [{ name: "demo-check", command: 'node -e "process.exit(0)"' }] }),
    session: gateSession,
  });
  const sha = git("rev-parse", "feature");
  const approval = await gate.approve({ branch: "feature", sha, approver: "demo", ttlSeconds: 900 });
  console.log(`[4/5] gate approved ${approval.sha} by ${approval.approver} (expires ${approval.expiresAt})`);

  const checks = await gate.check({ branch: "feature", base: "main" });
  console.log(`      checks: ${checks.results.map((check) => `${check.name}=${check.ok ? "ok" : "failed"}`).join(", ")}`);
  const merged = await gate.merge({ branch: "feature", base: "main" });
  console.log(`[5/5] fast-forward merged ${merged.base} -> ${merged.sha}`);

  rmSync(dir, { recursive: true, force: true });
  return 0;
}

main()
  .then((code) => {
    if (code !== 0) process.exitCode = code;
  })
  .catch((error: unknown) => {
    console.error(`demo failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
