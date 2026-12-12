import type { SafetyMode, SafetyModeSource } from "@harness/core";

export interface SafetyStartupInput {
  cli?: SafetyMode;
  configMode: SafetyMode;
  configSource: SafetyModeSource;
  resumedMode?: SafetyMode;
}

export interface SafetyStartup {
  mode: SafetyMode;
  source: SafetyModeSource;
}

/**
 * Precedence: explicit CLI flag > mode recorded in a resumed session > config/env/default.
 * A resumed session keeps its recorded mode unless the user explicitly passes --safety,
 * so changing HARNESS_SAFETY or the config file cannot silently relax an existing session.
 */
export function resolveStartupSafety(input: SafetyStartupInput): SafetyStartup {
  if (input.cli !== undefined) return { mode: input.cli, source: "cli" };
  if (input.resumedMode !== undefined) return { mode: input.resumedMode, source: "resume" };
  return { mode: input.configMode, source: input.configSource };
}

export function isNonInteractive(argv: { headless?: string }, stdinIsTTY = process.stdin.isTTY): boolean {
  return argv.headless !== undefined || stdinIsTTY !== true;
}

/** off is an explicit opt-in in non-interactive runs: the user must also pass --yes-off. */
export function wouldNeedYesOff(mode: SafetyMode, interactive: boolean): boolean {
  return mode === "off" && !interactive;
}

export function safetyBanner(mode: SafetyMode): string | undefined {
  if (mode === "permissive") {
    return [
      "",
      "================================================================",
      " SAFETY MODE: permissive",
      " workspace writes and routine commands run WITHOUT approval.",
      " Hard limits still ask: credentials, outside-workspace paths,",
      " git history rewrites, destructive deletes, background processes.",
      "================================================================",
      "",
    ].join("\n");
  }
  if (mode === "off") {
    return [
      "",
      "================================================================",
      " SAFETY MODE: off",
      " approvals and path/command restrictions are DISABLED.",
      " audit events, loop/cost limits, safety-config immutability and",
      " subagent narrowing still apply. Use only on a trusted workspace.",
      "================================================================",
      "",
    ].join("\n");
  }
  return undefined;
}

export function printSafetyBanner(mode: SafetyMode, out: NodeJS.WritableStream = process.stderr): void {
  const banner = safetyBanner(mode);
  if (banner) out.write(banner);
}
