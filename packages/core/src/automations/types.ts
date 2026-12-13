export type AutomationSpec =
  | { kind: "interval"; minutes: number }
  | { kind: "daily"; at: string; offsetMinutes: number };

export interface AutomationRecord {
  id: string;
  prompt: string;
  spec: AutomationSpec;
  enabled: boolean;
  lastRunAt?: string;
  nextRunAt: string;
  runningSince?: string;
}

export type AutomationEvent =
  | { type: "automation_fired"; id: string; at: string; nextRunAt: string }
  | { type: "automation_skipped"; id: string; at: string; reason: string }
  | { type: "automation_caught_up"; id: string; at: string; missed: number };

export interface AutomationTickResult {
  fired: string[];
  skipped: string[];
  caughtUp: string[];
}
