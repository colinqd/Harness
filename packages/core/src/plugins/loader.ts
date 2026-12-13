import { existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import type { Capability, RiskLevel, ToolContext, ToolDefinition, ToolResult } from "../types.js";
import { validateParametersSchema, toZodSchema } from "./schema.js";
import type {
  InvalidPlugin,
  LoadedPlugins,
  PluginContext,
  PluginModule,
  PluginStatus,
  PluginToolDefinition,
} from "./types.js";

export const PLUGINS_DIR = [".harness", "plugins"] as const;
export const PLUGIN_TOOL_PREFIX = "plugin__";
export const DEFAULT_PLUGIN_TIMEOUT_MS = 30_000;

const RISK_LEVELS: RiskLevel[] = ["low", "medium", "high"];
const CAPABILITIES: Capability[] = ["fs.read", "fs.write", "process.exec", "network"];

export interface LoadPluginsOptions {
  /** Per-call budget for plugin tools; a tool or plugin can override it. */
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Test seam: source of `Date.now()`-free module URLs, unused by default. */
  now?: () => number;
}

export function pluginToolName(plugin: string, tool: string): string {
  return `${PLUGIN_TOOL_PREFIX}${sanitize(plugin)}__${sanitize(tool)}`;
}

export function parsePluginToolName(name: string): { plugin: string; tool: string } | undefined {
  if (!name.startsWith(PLUGIN_TOOL_PREFIX)) return undefined;
  const rest = name.slice(PLUGIN_TOOL_PREFIX.length);
  const split = rest.indexOf("__");
  if (split <= 0 || split === rest.length - 2) return undefined;
  return { plugin: rest.slice(0, split), tool: rest.slice(split + 2) };
}

export function sanitize(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]/g, "_");
  return cleaned === "" ? "plugin" : cleaned;
}

/** One module → status + tools; every problem is reported, never thrown, so siblings load. */
async function loadOne(
  workspace: string,
  file: string,
  defaultTimeoutMs: number,
  taken: Map<string, string>,
  now: () => number,
): Promise<{ status: PluginStatus; invalid?: InvalidPlugin; tools: ToolDefinition<Record<string, unknown>>[] }> {
  const label = relative(workspace, file).split("\\").join("/");
  const fail = (name: string, reason: string) => ({
    status: {
      name,
      path: label,
      status: "invalid" as const,
      toolCount: 0,
      tools: [],
      error: reason,
      code: "plugin_invalid" as const,
    },
    invalid: { name, path: label, reason, code: "plugin_invalid" as const },
    tools: [],
  });

  let module: unknown;
  try {
    module = (await import(`${pathToFileURL(file).href}?v=${now()}`)) as unknown;
  } catch (error) {
    const name = file.replace(/\.(mjs|js)$/, "").split(/[\\/]/).pop() ?? "plugin";
    return fail(name, `cannot load plugin: ${error instanceof Error ? error.message : String(error)}`);
  }

  const record = (module ?? {}) as Record<string, unknown>;
  const declared = record.plugin ?? record;
  const pluginRecord = isPlainObject(declared) ? declared : {};
  const name = typeof pluginRecord.name === "string" && pluginRecord.name.trim() !== "" ? pluginRecord.name.trim() : undefined;
  if (!name) return fail(label, "plugin must export { name, tools }");
  const existing = taken.get(name);
  if (existing) return fail(name, `duplicate plugin name ${name} (already loaded from ${existing})`);

  const tools = pluginRecord.tools;
  if (!Array.isArray(tools) || tools.length === 0) return fail(name, `plugin ${name} must export a non-empty tools array`);
  const pluginTimeout =
    typeof pluginRecord.timeoutMs === "number" && pluginRecord.timeoutMs > 0 ? pluginRecord.timeoutMs : defaultTimeoutMs;

  const built: ToolDefinition<Record<string, unknown>>[] = [];
  const seen = new Set<string>();
  for (const raw of tools) {
    if (!isPlainObject(raw)) return fail(name, `plugin ${name} has a tool that is not an object`);
    const tool = raw as unknown as PluginToolDefinition;
    if (typeof tool.name !== "string" || tool.name.trim() === "") return fail(name, `plugin ${name} has a tool without a name`);
    const toolName = tool.name.trim();
    if (seen.has(toolName)) return fail(name, `plugin ${name} declares tool ${toolName} twice`);
    seen.add(toolName);
    if (typeof tool.run !== "function") return fail(name, `plugin ${name} tool ${toolName} has no run() function`);
    const risk = (tool.risk ?? "high") as RiskLevel;
    if (!RISK_LEVELS.includes(risk)) {
      return fail(name, `plugin ${name} tool ${toolName}: risk must be one of ${RISK_LEVELS.join(", ")}`);
    }
    const capabilities = tool.capabilities ?? [];
    if (!Array.isArray(capabilities) || capabilities.some((item) => !CAPABILITIES.includes(item as Capability))) {
      return fail(name, `plugin ${name} tool ${toolName}: capabilities must be one of ${CAPABILITIES.join(", ")}`);
    }
    const schemaError = validateParametersSchema(tool.parameters, toolName);
    if (schemaError) return fail(name, `plugin ${name}: ${schemaError}`);
    built.push(
      toToolDefinition({
        pluginName: name,
        tool: { ...tool, name: toolName, risk, capabilities: capabilities as Capability[] },
        timeoutMs: typeof tool.timeoutMs === "number" && tool.timeoutMs > 0 ? tool.timeoutMs : pluginTimeout,
        zodschema: toZodSchema(tool.parameters),
      }),
    );
  }

  taken.set(name, label);
  return {
    status: { name, path: label, status: "ok", toolCount: built.length, tools: built.map((tool) => tool.name) },
    tools: built,
  };
}

function toToolDefinition(input: {
  pluginName: string;
  tool: PluginToolDefinition;
  timeoutMs: number;
  zodschema: ReturnType<typeof toZodSchema>;
}): ToolDefinition<Record<string, unknown>> {
  const { pluginName, tool, timeoutMs, zodschema } = input;
  const name = pluginToolName(pluginName, tool.name);
  return {
    name,
    description: `[plugin:${pluginName}] ${tool.description ?? tool.name}`.trim(),
    inputSchema: zodschema,
    risk: (tool.risk ?? "high") as RiskLevel,
    capabilities: tool.capabilities ?? [],
    idempotent: false,
    timeoutMs,
    async execute(args, ctx: ToolContext): Promise<ToolResult> {
      // The context is a frozen snapshot: no permission engine, no registry, no way
      // to reach another tool. A plugin is untrusted code with exactly these fields.
      const context: PluginContext = Object.freeze({
        workspace: ctx.workspace,
        sessionId: ctx.sessionId,
        logger: Object.freeze({
          info: (message: string) => writeLog(pluginName, "info", message),
          warn: (message: string) => writeLog(pluginName, "warn", message),
          error: (message: string) => writeLog(pluginName, "error", message),
        }),
      });
      try {
        const outcome = await withTimeout(Promise.resolve(tool.run(args ?? {}, context)), timeoutMs);
        return normalizeOutcome(outcome, pluginName, tool.name);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const timeout = (error as { code?: unknown } | null)?.code === "plugin_timeout";
        return {
          content: timeout ? `plugin tool ${name} did not answer within ${timeoutMs}ms` : `plugin tool ${name} failed: ${message}`,
          isError: true,
          metadata: {
            plugin: pluginName,
            pluginTool: tool.name,
            pluginErrorCode: timeout ? "plugin_timeout" : "plugin_error",
          },
        };
      }
    },
  };
}

function normalizeOutcome(outcome: unknown, pluginName: string, toolName: string): ToolResult {
  const metadata = { plugin: pluginName, pluginTool: toolName };
  if (typeof outcome === "string") return { content: outcome, metadata };
  if (isPlainObject(outcome) && typeof outcome.content === "string") {
    return { content: outcome.content, isError: outcome.isError === true, metadata };
  }
  return { content: JSON.stringify(outcome ?? null, null, 2), metadata };
}

function writeLog(plugin: string, level: "info" | "warn" | "error", message: string): void {
  process.stderr.write(`[plugin:${plugin}] ${level}: ${message}\n`);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const error = new Error(`plugin tool timed out after ${timeoutMs}ms`) as Error & { code?: string };
      error.code = "plugin_timeout";
      reject(error);
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Loads `.harness/plugins/*.mjs`. A plugin that fails validation is skipped with a
 * reason: one broken plugin must not stop the session or hide the working ones.
 */
export async function loadPlugins(workspace: string, options: LoadPluginsOptions = {}): Promise<LoadedPlugins> {
  const dir = join(workspace, ...PLUGINS_DIR);
  const env = options.env ?? process.env;
  const fromEnv = Number(env.HARNESS_PLUGIN_TIMEOUT_MS);
  const defaultTimeoutMs =
    options.timeoutMs ?? (Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_PLUGIN_TIMEOUT_MS);
  if (!existsSync(dir)) return { plugins: [], invalid: [], tools: [] };

  const now = options.now ?? (() => Date.now());
  const taken = new Map<string, string>();
  const plugins: PluginStatus[] = [];
  const invalid: InvalidPlugin[] = [];
  const tools: ToolDefinition<Record<string, unknown>>[] = [];

  for (const file of readdirSync(dir).sort()) {
    if (!file.endsWith(".mjs") && !file.endsWith(".js")) continue;
    const loaded = await loadOne(workspace, join(dir, file), defaultTimeoutMs, taken, now);
    plugins.push(loaded.status);
    if (loaded.invalid) invalid.push(loaded.invalid);
    tools.push(...loaded.tools);
  }
  return { plugins, invalid, tools };
}
