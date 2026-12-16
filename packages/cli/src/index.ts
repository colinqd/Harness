#!/usr/bin/env node
import {
  HookRunner,
  SessionStore,
  VERSION,
  loadHooks,
  loadMcpTools,
  loadPlugins,
  type HarnessConfig,
} from "@harness/core";
import { parseArgs, usage } from "./args.js";
import { runHeadless } from "./headless.js";
import { runRepl } from "./repl.js";
import { setupProvider } from "./runtime.js";
import { isNonInteractive, printSafetyBanner, resolveStartupSafety } from "./safety.js";
import { runThreadCommand } from "./thread.js";
import { runDiffCommand, runForkCommand, runReplayCommand } from "./trace.js";
import { runInstructionsCommand } from "./instructions.js";
import { runCrewCommand } from "./crew.js";
import { runGateCommand } from "./gate.js";
import { runAutoCommand } from "./automations.js";
import { runModelsCommand } from "./models.js";
import { runMemoryCommand } from "./memory.js";
import { runWebCommand } from "./web.js";
import { runDoctorCommand } from "./doctor.js";
import { runMcpCommand } from "./mcp.js";
import { runSkillsCommand } from "./skills.js";
import { runPluginsCommand } from "./plugins.js";
import { runInitCommand } from "./init.js";
import { runDesktopCommand } from "./desktop.js";

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  if (argv[0] === "init") {
    return await runInitCommand(argv.slice(1), { interactive: Boolean(process.stdin.isTTY) });
  }

  if (argv[0] === "skills") {
    return await runSkillsCommand(argv.slice(1));
  }

  if (argv[0] === "plugins") {
    return await runPluginsCommand(argv.slice(1));
  }

  if (argv[0] === "mcp") {
    return await runMcpCommand(argv.slice(1));
  }

  if (argv[0] === "doctor") {
    return await runDoctorCommand(argv.slice(1));
  }

  if (argv[0] === "web") {
    return await runWebCommand(argv.slice(1));
  }

  if (argv[0] === "desktop") {
    return await runDesktopCommand(argv.slice(1));
  }

  if (argv[0] === "models") {
    return await runModelsCommand(argv.slice(1));
  }

  if (argv[0] === "memory") {
    return await runMemoryCommand(argv.slice(1));
  }

  if (argv[0] === "auto" || argv[0] === "automations") {
    return await runAutoCommand(argv[0] === "automations" ? argv.slice(1) : argv.slice(1));
  }

  if (argv[0] === "crew") {
    return await runCrewCommand(argv.slice(1));
  }

  if (argv[0] === "gate") {
    return await runGateCommand(argv.slice(1));
  }

  if (argv[0] === "instructions") {
    return await runInstructionsCommand(argv.slice(1));
  }

  if (argv[0] === "replay") {
    return await runReplayCommand(argv.slice(1));
  }

  if (argv[0] === "fork") {
    return await runForkCommand(argv.slice(1));
  }

  if (argv[0] === "diff") {
    return await runDiffCommand(argv.slice(1));
  }

  if (argv[0] === "thread" || argv[0] === "threads") {
    return await runThreadCommand(argv[0] === "threads" ? ["list", ...argv.slice(1)] : argv.slice(1));
  }

  const { args, errors } = parseArgs(argv);
  if (args.help) {
    process.stdout.write(usage());
    return 0;
  }
  if (args.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (errors.length > 0) {
    process.stderr.write(`${errors.map((error) => `error: ${error}`).join("\n")}\n\n${usage()}`);
    return 2;
  }

  const setup = await setupProvider({
    ...(args.cwd ? { workspace: args.cwd } : {}),
    ...(args.provider ? { providerKind: args.provider } : {}),
    ...(args.model ? { model: args.model } : {}),
    ...(args.sessionDir ? { sessionDir: args.sessionDir } : {}),
    ...(args.safety ? { safety: args.safety } : {}),
    ...(args.approval ? { approvalPolicy: args.approval } : {}),
    ...(args.noStream ? { stream: false } : {}),
  });
  const config = setup.config;
  const provider = setup.provider;

  const store = new SessionStore(config.sessionDir);
  const resumed = args.resume ? store.resume(args.resume) : undefined;
  const resumedMode = resumed?.safetyMode();
  const startup = resolveStartupSafety({
    ...(args.safety ? { cli: args.safety } : {}),
    configMode: config.safety.mode,
    configSource: config.safety.source,
    ...(resumedMode ? { resumedMode } : {}),
  });

  const interactive = !isNonInteractive(args);
  if (startup.mode === "off" && !interactive && !args.yesOff) {
    process.stderr.write(
      "error: --safety off requires --yes-off in non-interactive mode (off disables approvals and path/command restrictions)\n",
    );
    return 2;
  }

  const activeConfig: HarnessConfig = {
    ...config,
    safety: { mode: startup.mode, source: startup.source },
  };
  printSafetyBanner(startup.mode, process.stderr);

  const session =
    resumed ??
    store.create({
      workspace: activeConfig.workspace,
      provider: provider.id,
      model: provider.model,
      safetyMode: startup.mode,
      safetySource: startup.source,
    });

  if (resumed && resumedMode !== startup.mode) {
    resumed.append({
      type: "safety_mode_changed",
      from: resumedMode ?? null,
      to: startup.mode,
      source: startup.source,
    });
  }

  const mcp = await loadMcpTools(activeConfig.workspace).catch((error: unknown) => {
    process.stderr.write(`[harness] mcp disabled: ${error instanceof Error ? error.message : String(error)}\n`);
    return undefined;
  });
  for (const server of mcp?.servers ?? []) {
    if (server.status === "failed") process.stderr.write(`[harness] mcp server ${server.name} failed: ${server.error ?? "unknown"}\n`);
  }
  const pluginSet = await loadPlugins(activeConfig.workspace).catch((error: unknown) => {
    process.stderr.write(`[harness] plugins disabled: ${error instanceof Error ? error.message : String(error)}\n`);
    return undefined;
  });
  for (const plugin of pluginSet?.invalid ?? []) {
    process.stderr.write(`[harness] plugin ${plugin.name} skipped: ${plugin.reason} (${plugin.code})\n`);
  }
  const pluginTools = pluginSet?.tools ?? [];
  const combinedTools = [...(mcp?.tools ?? []), ...pluginTools];
  const extraTools = combinedTools.length > 0 ? combinedTools : undefined;
  const hookSet = await loadHooks(activeConfig.workspace).catch((error: unknown) => {
    process.stderr.write(`[harness] hooks disabled: ${error instanceof Error ? error.message : String(error)}\n`);
    return undefined;
  });
  const hooks =
    hookSet && hookSet.hooks.length > 0
      ? new HookRunner({ hooks: hookSet.hooks, settings: hookSet.settings })
      : undefined;
  if (hooks) process.stderr.write(`[harness] ${hooks.count} hook(s) loaded from .harness/hooks\n`);

  try {
    if (args.headless !== undefined) {
      return await runHeadless({
        config: activeConfig,
        provider,
        session,
        prompt: args.headless,
        autoApprove: args.yes,
        ...(extraTools ? { extraTools } : {}),
        ...(hooks ? { hooks } : {}),
      });
    }

    return await runRepl({
      config: activeConfig,
      provider,
      session,
      store,
      autoApprove: args.yes,
      ...(extraTools ? { extraTools } : {}),
      ...(hooks ? { hooks } : {}),
    });
  } finally {
    await mcp?.close();
  }
}

main()
  .then((code) => {
    if (code !== 0) process.exitCode = code;
  })
  .catch((error: unknown) => {
    process.stderr.write(`fatal: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
