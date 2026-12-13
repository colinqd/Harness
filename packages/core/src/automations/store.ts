import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HarnessError } from "../errors.js";
import type { AutomationEvent, AutomationRecord } from "./types.js";

export class AutomationStore {
  readonly path: string;
  readonly eventLogPath: string;

  constructor(path: string) {
    this.path = path;
    this.eventLogPath = join(dirname(path), "automations.events.jsonl");
  }

  load(): AutomationRecord[] {
    if (!existsSync(this.path)) return [];
    const raw = readFileSync(this.path, "utf8").trim();
    if (raw === "") return [];
    try {
      const parsed = JSON.parse(raw) as { automations?: AutomationRecord[] };
      if (!Array.isArray(parsed.automations)) {
        throw new HarnessError(`invalid automations file: ${this.path}`, "automation_store");
      }
      return parsed.automations;
    } catch (error) {
      if (error instanceof HarnessError) throw error;
      throw new HarnessError(
        `invalid automations file: ${this.path} (${error instanceof Error ? error.message : String(error)})`,
        "automation_store",
      );
    }
  }

  save(records: AutomationRecord[]): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, `${JSON.stringify({ automations: records }, null, 2)}\n`, "utf8");
  }

  appendEvent(event: AutomationEvent): void {
    mkdirSync(dirname(this.eventLogPath), { recursive: true });
    appendFileSync(this.eventLogPath, `${JSON.stringify(event)}\n`, "utf8");
  }

  readEvents(): AutomationEvent[] {
    if (!existsSync(this.eventLogPath)) return [];
    return readFileSync(this.eventLogPath, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as AutomationEvent);
  }
}
