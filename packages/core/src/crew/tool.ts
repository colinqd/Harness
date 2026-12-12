import type { Session } from "../session/store.js";
import type { ToolDefinition } from "../types.js";
import type { CrewRuntime } from "./runtime.js";
import { crewAskSchema, crewTaskSchema, type CrewAsk, type CrewTaskInput } from "./types.js";
import { validateAsk } from "./validate.js";

export const SPAWN_CREW_THREAD_TOOL = "spawn_crew_thread";
export const RAISE_ASK_TOOL = "raise_ask";

export interface SpawnCrewThreadToolOptions {
  crew: CrewRuntime;
  parentSession: Session;
  crewDepth?: number;
}

export function createSpawnCrewThreadTool(options: SpawnCrewThreadToolOptions): ToolDefinition<CrewTaskInput> {
  return {
    name: SPAWN_CREW_THREAD_TOOL,
    description:
      "Spawn a crew thread with a self-contained Task. It sees only the Task, runs in its own workspace, and returns only a Report. A crew thread cannot spawn another crew thread.",
    inputSchema: crewTaskSchema,
    risk: "high",
    capabilities: ["process.exec", "fs.read", "fs.write"],
    idempotent: false,
    async execute(input) {
      try {
        const result = await options.crew.spawn({
          task: input,
          parentSession: options.parentSession,
          crewDepth: options.crewDepth ?? 0,
        });
        return { content: JSON.stringify(result.report), isError: result.failed };
      } catch (error) {
        return {
          content: `crew spawn failed: ${error instanceof Error ? error.message : String(error)}`,
          isError: true,
        };
      }
    },
  };
}

export function createRaiseAskTool(onAsk: (ask: CrewAsk) => void): ToolDefinition<CrewAsk> {
  return {
    name: RAISE_ASK_TOOL,
    description:
      "Record a decision the captain must make. Use this instead of putting a question in your conclusion; the captain answers or rejects it explicitly.",
    inputSchema: crewAskSchema,
    risk: "low",
    capabilities: [],
    idempotent: false,
    async execute(input) {
      const ask = validateAsk(input);
      onAsk(ask);
      return { content: `ask recorded: ${ask.title}` };
    },
  };
}
