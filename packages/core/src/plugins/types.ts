import type { Capability, RiskLevel } from "../types.js";

/** What a `.harness/plugins/*.mjs` module may ask the harness for, and nothing more. */
export interface PluginContext {
  /** Absolute workspace root the turn runs in. Read-only: the object is frozen. */
  readonly workspace: string;
  readonly sessionId: string;
  readonly logger: {
    info(message: string): void;
    warn(message: string): void;
    error(message: string): void;
  };
}

export interface PluginToolResult {
  content: string;
  isError?: boolean;
}

export interface PluginToolDefinition {
  name: string;
  description?: string;
  /** JSON Schema subset: type/properties/required (+description, additionalProperties). */
  parameters: unknown;
  risk?: RiskLevel;
  capabilities?: Capability[];
  timeoutMs?: number;
  run(args: Record<string, unknown>, context: PluginContext): unknown;
}

/** What `.harness/plugins/<name>.mjs` must export. */
export interface PluginModule {
  name: string;
  tools: PluginToolDefinition[];
  timeoutMs?: number;
}

export type PluginStatusKind = "ok" | "invalid" | "disabled";

export interface PluginStatus {
  name: string;
  /** Workspace-relative module path. */
  path: string;
  status: PluginStatusKind;
  toolCount: number;
  tools: string[];
  error?: string;
  code?: "plugin_invalid";
}

export interface InvalidPlugin {
  name: string;
  path: string;
  reason: string;
  code: "plugin_invalid";
}

export interface LoadedPlugins {
  plugins: PluginStatus[];
  invalid: InvalidPlugin[];
  tools: import("../types.js").ToolDefinition<Record<string, unknown>>[];
}
