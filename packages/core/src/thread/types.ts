import { z } from "zod";
import { EMPTY_COST, costSchema, tokensOf, type CostInfo } from "../cost.js";
import type { Usage } from "../types.js";
import { WORKSPACE_CONVENTIONS } from "./conventions.js";

export const THREAD_STATUSES = ["working", "waiting", "idle", "failed", "archived"] as const;
export type ThreadStatus = (typeof THREAD_STATUSES)[number];

export const taskSchema = z.object({
  goal: z.string().min(1),
  completionCriteria: z.array(z.string().min(1)).min(1),
  boundaries: z.array(z.string()).default([]),
  prerequisites: z.array(z.string()).default([]),
});

export type Task = z.infer<typeof taskSchema>;
export type TaskInput = z.input<typeof taskSchema>;

export const askSchema = z
  .object({
    title: z.string().min(1),
    context: z.string().min(1),
    options: z.array(z.string().min(1)).min(2),
    recommended: z.number().int().min(0),
  })
  .superRefine((ask, ctx) => {
    if (ask.recommended >= ask.options.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["recommended"],
        message: "recommended must index an existing option",
      });
    }
  });

export type Ask = z.infer<typeof askSchema>;
export type AskInput = z.input<typeof askSchema>;

export type ThreadCost = CostInfo;

export { costSchema as threadCostSchema };

export const reportSchema = z.object({
  conclusion: z.string().min(1),
  artifacts: z.array(z.string()).default([]),
  asks: z.array(askSchema).default([]),
  cost: costSchema.default(EMPTY_COST),
  notes: z.array(z.string()).default([]),
});

export type Report = z.infer<typeof reportSchema>;
export type ReportInput = z.input<typeof reportSchema>;

export function usageToCost(usage: Usage | undefined): ThreadCost {
  return tokensOf(usage);
}

export function renderTask(task: Task): string {
  const list = (items: string[]): string => (items.length > 0 ? items.map((item) => `- ${item}`).join("\n") : "- (none)");
  return [
    "Task",
    `Goal: ${task.goal}`,
    "",
    "Completion criteria:",
    list(task.completionCriteria),
    "",
    "Boundaries (do not do):",
    list(task.boundaries),
    "",
    "Prerequisites you may rely on:",
    list(task.prerequisites),
  ].join("\n");
}

export const CHILD_SYSTEM_PROMPT = [
  "You are a child thread in a harness crew.",
  "You only see the Task below; you do not see the parent thread's context.",
  "Work inside your own workspace and return a concise conclusion.",
  "Do not stream progress to the parent; the parent consumes only your final Report.",
  ...WORKSPACE_CONVENTIONS,
].join("\n");
