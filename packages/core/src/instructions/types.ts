export type InstructionSource = "session" | "memory" | "directory" | "rule" | "project" | "global" | "default";

export interface InstructionLayer {
  source: InstructionSource;
  label: string;
  path?: string;
  content: string;
  priority: number;
  tokens: number;
}

export interface SkippedInstruction {
  source: InstructionSource;
  label: string;
  path?: string;
  tokens: number;
  reason: "budget";
}

import type { InvalidSkill, SkillIndexEntry } from "../skills/types.js";

export type { SkillIndexEntry } from "../skills/types.js";

export interface LoadedInstructions {
  layers: InstructionLayer[];
  skipped: SkippedInstruction[];
  text: string;
  tokens: number;
  budgetTokens: number;
  skills: SkillIndexEntry[];
  /** SKILL.md files that exist but could not be parsed; reported, never fatal. */
  invalidSkills: InvalidSkill[];
}

export const DEFAULT_INSTRUCTION_BUDGET = 2_000;

export const BUILTIN_INSTRUCTIONS = [
  "Follow the repository's existing conventions before inventing new ones.",
  "Never print, commit or copy secrets or credential files.",
  "Do not run destructive git commands (reset --hard, clean -fd, force push) without explicit approval.",
  "Keep changes inside the workspace; report what you could not verify.",
].join("\n");
