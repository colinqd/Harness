import { z } from "zod";

export const MEMORY_PATH = [".harness", "memory", "entries.jsonl"] as const;
export const MEMORY_FILE = MEMORY_PATH.join("/");

export const memoryEntrySchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  tags: z.array(z.string()).default([]),
  createdAt: z.string().min(1),
  source: z.string().default("cli"),
});

export type MemoryEntry = z.infer<typeof memoryEntrySchema>;

export interface MemoryAddInput {
  text: string;
  tags?: string[];
  source?: string;
  now?: Date;
}

/** Default share of the instruction budget reserved for memory. */
export const DEFAULT_MEMORY_BUDGET = 400;
