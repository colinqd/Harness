#!/usr/bin/env node
import { SessionStore, VERSION, loadConfig, type ApprovalMode } from "@harness/core";
import { parseArgs, usage } from "./args.js";
import { runHeadless } from "./headless.js";
import { runRepl } from "./repl.js";
import { createProvider } from "./runtime.js";

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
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

  const approvalMode: ApprovalMode | undefined = args.yes ? "allow" : undefined;
  const config = loadConfig({
    ...(args.cwd ? { workspace: args.cwd } : {}),
    ...(args.provider ? { provider: args.provider } : {}),
    ...(args.model ? { model: args.model } : {}),
    ...(args.sessionDir ? { sessionDir: args.sessionDir } : {}),
    ...(approvalMode ? { approvalMode } : {}),
  });
  const { provider, notice } = createProvider(config);
  if (notice) process.stderr.write(`${notice}\n`);

  const store = new SessionStore(config.sessionDir);
  const session = args.resume
    ? store.resume(args.resume)
    : store.create({ workspace: config.workspace, provider: provider.id, model: provider.model });

  if (args.headless !== undefined) {
    return await runHeadless({
      config,
      provider,
      session,
      prompt: args.headless,
      autoApprove: args.yes,
    });
  }

  return await runRepl({ config, provider, session, store, autoApprove: args.yes });
}

main()
  .then((code) => {
    if (code !== 0) process.exitCode = code;
  })
  .catch((error: unknown) => {
    process.stderr.write(`fatal: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
