import { z } from "zod";
import { artifactSchema } from "../artifacts/types.js";

export const subagentCostSchema = z.object({
  inputTokens: z.number().int().min(0).default(0),
  outputTokens: z.number().int().min(0).default(0),
  dollars: z.number().min(0).optional(),
});

export type SubagentCost = z.infer<typeof subagentCostSchema>;

export const spawnSubagentInputSchema = z.object({
  task: z.string().min(1).describe("The self-contained task the subagent must complete"),
  done_criteria: z
    .array(z.string().min(1))
    .min(1)
    .describe("Completion criteria; at least one is required"),
  scope_out: z.array(z.string()).default([]).describe("What the subagent must not do"),
  max_steps: z.number().int().min(1).max(100).default(12).describe("Provider call limit (default 12)"),
});

export type SpawnSubagentInput = z.input<typeof spawnSubagentInputSchema>;
export type SpawnSubagentArgs = z.infer<typeof spawnSubagentInputSchema>;

export const subagentReportSchema = z.object({
  conclusion: z.string().min(1),
  artifacts: z.array(artifactSchema).default([]),
  needs_parent: z.array(z.string()).default([]),
  cost: subagentCostSchema.default({ inputTokens: 0, outputTokens: 0 }),
});

export type SubagentReport = z.infer<typeof subagentReportSchema>;

export const SUBAGENT_SYSTEM_PROMPT = [
  "You are a subagent in the harness.",
  "Your context starts from the Task only; you cannot see the parent thread's messages.",
  "Work inside the shared workspace and return one final conclusion.",
  "The parent only consumes your structured Report, not your intermediate steps.",
].join("\n");

export function renderSubagentTask(input: SpawnSubagentArgs): string {
  const list = (items: string[]): string => (items.length > 0 ? items.map((item) => `- ${item}`).join("\n") : "- (none)");
  return [
    "Task",
    input.task,
    "",
    "Done criteria:",
    list(input.done_criteria),
    "",
    "Out of scope:",
    list(input.scope_out),
    "",
    "When finished, answer with a concise conclusion. Do not ask the parent for intermediate progress.",
  ].join("\n");
}
