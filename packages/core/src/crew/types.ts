import { z } from "zod";
import { artifactSchema } from "../artifacts/types.js";

export const CREW_PROTOCOL_VERSION = 1 as const;

export const crewTaskSchema = z.object({
  goal: z.string().trim().min(1).describe("One-sentence objective the unit must reach"),
  done_criteria: z
    .array(z.string().trim().min(1))
    .min(1)
    .describe("Decidable completion criteria; at least one is required"),
  scope_out: z.array(z.string().trim().min(1)).default([]),
  context_files: z.array(z.string().trim().min(1)).default([]),
  model_hint: z.string().trim().min(1).optional(),
});

export type CrewTaskInput = z.input<typeof crewTaskSchema>;
export type CrewTask = z.infer<typeof crewTaskSchema>;

export const crewCostSchema = z.object({
  inputTokens: z.number().int().min(0).default(0),
  outputTokens: z.number().int().min(0).default(0),
  dollars: z.number().min(0).optional(),
});

export type CrewCost = z.infer<typeof crewCostSchema>;

export const crewAskOptionSchema = z.object({
  label: z.string().trim().min(1).max(40).describe("Short option label, plain text"),
  does: z.string().trim().min(1).optional().describe("What picking this option does"),
});

export const crewAskSchema = z.object({
  title: z.string().trim().min(1).max(80),
  context: z.string().trim().min(1),
  options: z.array(crewAskOptionSchema).min(1).max(4),
  recommended: z.number().int().min(0).optional(),
  expiresAt: z.string().datetime().optional(),
});

export type CrewAsk = z.infer<typeof crewAskSchema>;

export const crewReportSchema = z.object({
  conclusion: z.string().trim().min(1),
  artifacts: z.array(artifactSchema),
  needs_parent: z.array(z.string().trim().min(1)),
  cost: crewCostSchema,
  asks: z.array(crewAskSchema).default([]),
});

export type CrewReportInput = z.input<typeof crewReportSchema>;
export type CrewReport = z.infer<typeof crewReportSchema>;

export const crewDecisionSchema = z.object({
  askTitle: z.string().trim().min(1),
  decision: z.string().trim().min(1),
  by: z.enum(["parent", "user"]),
  rationale: z.string().trim().min(1).optional(),
});

export type CrewDecision = z.infer<typeof crewDecisionSchema>;

export interface CrewOwnerState {
  unitId: string;
  owner?: string;
}

export const CREW_SYSTEM_PROMPT = [
  "You are a crew thread in a harness.",
  "Your context starts from the Task only; you cannot see the captain's messages.",
  "Work inside your own workspace and return one final conclusion.",
  "The captain consumes only your structured Report, not your intermediate steps.",
  "If you need a decision the Task cannot settle, call raise_ask; do not put a question in your conclusion.",
].join("\n");

export function renderCrewBrief(task: CrewTask): string {
  const list = (items: string[]): string => (items.length > 0 ? items.map((item) => `- ${item}`).join("\n") : "- (none)");
  return [
    "Task",
    task.goal,
    "",
    "Done criteria:",
    list(task.done_criteria),
    "",
    "Out of scope:",
    list(task.scope_out),
    "",
    "Files you may rely on:",
    list(task.context_files),
    "",
    "When finished, answer with a concise conclusion. Do not ask the captain for intermediate progress.",
  ].join("\n");
}

export const CREW_ERROR_CODES = {
  taskMissingGoal: "crew_task_missing_goal",
  taskMissingCriteria: "crew_task_missing_criteria",
  taskVagueCriterion: "crew_task_vague_criterion",
  taskInvalid: "crew_task_invalid",
  reportInvalid: "crew_report_invalid",
  reportBuriedAsk: "crew_report_buried_ask",
  askInvalid: "crew_ask_invalid",
  askMissingRecommended: "crew_ask_missing_recommended",
  askInvalidRecommended: "crew_ask_invalid_recommended",
  ownerConflict: "crew_owner_conflict",
  ownerInvalid: "crew_owner_invalid",
} as const;

export type CrewErrorCode = (typeof CREW_ERROR_CODES)[keyof typeof CREW_ERROR_CODES];
