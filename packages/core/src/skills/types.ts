/** Where a skill was found; earlier roots win when two skills share a name. */
export type SkillSource = "workspace" | "repo" | "global";

export const SKILL_SOURCES: SkillSource[] = ["workspace", "repo", "global"];

export interface SkillIndexEntry {
  name: string;
  description: string;
  /** Absolute path to the SKILL.md that defined this entry. */
  path: string;
  source: SkillSource;
  /** Globs the skill declares as its trigger; `when` is advisory, not a filter. */
  when?: string[];
  /** Tools the skill says it needs. Declarative for now: nothing enforces it. */
  allowedTools?: string[];
  /** True when one of `when` matched the target path of the current turn. */
  relevant?: boolean;
  /** The `when` pattern that matched, for the index marker. */
  matchedWhen?: string;
}

/** A SKILL.md that exists but could not be read as a skill. Never fatal to its siblings. */
export interface InvalidSkill {
  path: string;
  reason: string;
  code: "skill_invalid";
}

export interface DiscoveredSkills {
  skills: SkillIndexEntry[];
  invalid: InvalidSkill[];
}

export interface DiscoverSkillsOptions {
  workspace: string;
  /** Explicit skill root; when given it replaces discovery (used by tests and overrides). */
  skillsDir?: string;
  /** Overrides `~` for the global root, so tests never read the real home directory. */
  home?: string;
  /** Workspace-relative operation path used to decide which skills are relevant. */
  targetPath?: string;
}
