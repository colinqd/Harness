import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { HarnessError } from "../errors.js";
import type { HookEventName, HookModule } from "./types.js";

export const HOOKS_DIR = [".harness", "hooks"] as const;
export const HOOKS_CONFIG = [".harness", "hooks.json"] as const;
export const DEFAULT_HOOK_TIMEOUT_MS = 500;

const configSchema = z.object({
  /** A hook that cannot run would rather block the call; opt into the opposite here. */
  failOpen: z.boolean().default(false),
  timeoutMs: z.number().int().min(10).default(DEFAULT_HOOK_TIMEOUT_MS),
  disabled: z.array(z.string()).default([]),
});

export interface HookSettings {
  failOpen: boolean;
  timeoutMs: number;
  disabled: string[];
}

export interface LoadedHook extends HookModule {
  /** File the hook came from, relative to the workspace. */
  path: string;
}

export interface LoadedHooks {
  hooks: LoadedHook[];
  settings: HookSettings;
}

const EVENT_NAMES: HookEventName[] = ["preToolUse", "postToolUse", "userPrompt"];

/** `.harness/hooks.json` is optional; defaults are fail-closed with a 500ms budget. */
export function loadHookSettings(workspace: string): HookSettings {
  const path = join(workspace, ...HOOKS_CONFIG);
  if (!existsSync(path)) return { failOpen: false, timeoutMs: DEFAULT_HOOK_TIMEOUT_MS, disabled: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    throw new HarnessError(
      `${HOOKS_CONFIG.join("/")} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      "hooks_invalid",
    );
  }
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ");
    throw new HarnessError(`${HOOKS_CONFIG.join("/")} is invalid: ${details}`, "hooks_invalid");
  }
  return parsed.data;
}

/**
 * Loads every ESM module in `.harness/hooks/`. A module that does not export
 * `events` is a configuration error: silently ignoring a hook file is worse than
 * refusing to start, because the user thinks it is running.
 */
export async function loadHooks(workspace: string): Promise<LoadedHooks> {
  const settings = loadHookSettings(workspace);
  const dir = join(workspace, ...HOOKS_DIR);
  if (!existsSync(dir)) return { hooks: [], settings };

  const hooks: LoadedHook[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".mjs") && !name.endsWith(".js")) continue;
    const path = join(dir, name);
    const label = relative(workspace, path).split("\\").join("/");
    let module: unknown;
    try {
      module = (await import(`${pathToFileURL(path).href}?v=${Date.now()}`)) as unknown;
    } catch (error) {
      throw new HarnessError(
        `cannot load hook ${label}: ${error instanceof Error ? error.message : String(error)}`,
        "hooks_invalid",
      );
    }
    const record = (module ?? {}) as Record<string, unknown>;
    const events = record.events;
    if (typeof events !== "object" || events === null) {
      throw new HarnessError(`hook ${label} must export { name, events }`, "hooks_invalid");
    }
    const present = EVENT_NAMES.filter((event) => typeof (events as Record<string, unknown>)[event] === "function");
    if (present.length === 0) {
      throw new HarnessError(
        `hook ${label} exports no handler (expected one of ${EVENT_NAMES.join(", ")})`,
        "hooks_invalid",
      );
    }
    const hookName = typeof record.name === "string" && record.name !== "" ? record.name : name.replace(/\.(mjs|js)$/, "");
    if (settings.disabled.includes(hookName)) continue;
    hooks.push({
      name: hookName,
      path: label,
      events: events as HookModule["events"],
      ...(typeof record.timeoutMs === "number" ? { timeoutMs: record.timeoutMs } : {}),
      ...(typeof record.failOpen === "boolean" ? { failOpen: record.failOpen } : {}),
    });
  }
  return { hooks, settings };
}
