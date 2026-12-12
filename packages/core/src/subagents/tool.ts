import type { Session } from "../session/store.js";
import type { ToolDefinition } from "../types.js";
import type { SubagentPool, SubagentReportInfo, SubagentSpawnInfo } from "./pool.js";
import {
  spawnSubagentInputSchema,
  type SpawnSubagentArgs,
  type SpawnSubagentInput,
} from "./types.js";

export const SPAWN_SUBAGENT_TOOL = "spawn_subagent";

export interface SpawnSubagentToolOptions {
  pool: SubagentPool;
  parentSession: Session;
  depth: number;
}

export function createSpawnSubagentTool(options: SpawnSubagentToolOptions): ToolDefinition<SpawnSubagentInput> {
  return {
    name: SPAWN_SUBAGENT_TOOL,
    description:
      "Spawn a subagent with a cold context. It sees only task/done_criteria/scope_out, shares the workspace, and returns only a Report. done_criteria is required.",
    inputSchema: spawnSubagentInputSchema,
    risk: "high",
    capabilities: ["process.exec", "fs.read", "fs.write"],
    idempotent: false,
    async execute(args: SpawnSubagentInput, ctx) {
      const onSpawned = (info: SubagentSpawnInfo): void => {
        options.parentSession.append({
          type: "subagent_spawned",
          subagentId: info.subagentId,
          childSessionId: info.childSessionId,
          task: info.task,
          doneCriteria: info.doneCriteria,
          ...(info.scopeOut.length > 0 ? { scopeOut: info.scopeOut } : {}),
          maxSteps: info.maxSteps,
          depth: info.depth,
        });
      };
      const onReport = (info: SubagentReportInfo): void => {
        options.parentSession.append({
          type: "subagent_report",
          subagentId: info.subagentId,
          childSessionId: info.childSessionId,
          report: info.report,
          ...(info.failed ? { failed: true } : {}),
        });
      };

      try {
        const result = await options.pool.spawn(args as SpawnSubagentArgs, {
          parentSession: options.parentSession,
          parentDepth: options.depth,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          onSpawned,
          onReport,
        });
        return {
          content: JSON.stringify(result.report),
          isError: result.failed,
        };
      } catch (error) {
        return {
          content: `subagent spawn failed: ${error instanceof Error ? error.message : String(error)}`,
          isError: true,
        };
      }
    },
  };
}
