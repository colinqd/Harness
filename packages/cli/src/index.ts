#!/usr/bin/env node
import { SessionStore, VERSION, loadConfig, resolveModel, type HarnessConfig } from "@harness/core";
import { parseArgs, usage } from "./args.js";
import { runHeadless } from "./headless.js";
import { runRepl } from "./repl.js";
import { createProvider } from "./runtime.js";
import { isNonInteractive, printSafetyBanner, resolveStartupSafety } from "./safety.js";
import { runThreadCommand } from "./thread.js";
import { runInstructionsCommand } from "./instructions.js";
import { runCrewCommand } from "./crew.js";
import { runGateCommand } from "./gate.js";
import { runAutoCommand } from "./automations.js";
import { runModelsCommand } from "./models.js";

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  if (argv[0] === "models") {
    return await runModelsCommand(argv.slice(1));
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

  if (argv[0] === "thread" || argv[0] === "threads") {
    return await runThreadCommand(argv[0] === "threads" ? ["list"] : argv.slice(1));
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

  const config = loadConfig({
    ...(args.cwd ? { workspace: args.cwd } : {}),
    ...(args.provider ? { provider: args.provider } : {}),
    ...(args.model ? { model: args.model } : {}),
    ...(args.sessionDir ? { sessionDir: args.sessionDir } : {}),
    ...(args.safety ? { safety: { mode: args.safety } } : {}),
    ...(args.noStream ? { stream: false } : {}),
  });
  const resolvedModel = await resolveModel({
    ...(args.model ? { explicit: args.model } : {}),
    ...(process.env.MODEL ? { envModel: process.env.MODEL } : {}),
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
    baseUrl: config.baseUrl,
  });
  if (resolvedModel.source === "detected") {
    process.stderr.write(
      `[harness] model ${resolvedModel.model} (auto-detected from /models; pass --model to override)
`,
    );
  }
  const effectiveConfig: HarnessConfig = { ...config, model: resolvedModel.model };
  const { provider, notice } = createProvider(effectiveConfig);
  if (notice) process.stderr.write(`${notice}\n`);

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
    ...effectiveConfig,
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

  if (args.headless !== undefined) {
    return await runHeadless({
      config: activeConfig,
      provider,
      session,
      prompt: args.headless,
      autoApprove: args.yes,
    });
  }

  return await runRepl({
    config: activeConfig,
    provider,
    session,
    store,
    autoApprove: args.yes,
  });
}

main()
  .then((code) => {
    if (code !== 0) process.exitCode = code;
  })
  .catch((error: unknown) => {
    process.stderr.write(`fatal: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
