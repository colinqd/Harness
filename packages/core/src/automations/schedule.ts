import { HarnessError } from "../errors.js";
import type { AutomationSpec } from "./types.js";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

export function parseInterval(value: string): AutomationSpec {
  const match = value.trim().match(/^(\d+)\s*(m|h|d)?$/i);
  if (!match) {
    throw new HarnessError(`invalid interval: ${value} (use 30m, 2h or a number of minutes)`, "automation_spec");
  }
  const amount = Number(match[1]);
  const unit = (match[2] ?? "m").toLowerCase();
  const minutes = unit === "h" ? amount * 60 : unit === "d" ? amount * 24 * 60 : amount;
  if (!Number.isFinite(minutes) || minutes < 1) {
    throw new HarnessError(`invalid interval: ${value}`, "automation_spec");
  }
  return { kind: "interval", minutes };
}

/** "09:00+08:00" -> { at: "09:00", offsetMinutes: 480 }; offset optional (defaults to UTC). */
export function parseDaily(value: string): AutomationSpec {
  const match = value.trim().match(/^(\d{1,2}):(\d{2})(?:([+-])(\d{2}):?(\d{2}))?$/);
  if (!match) {
    throw new HarnessError(`invalid daily time: ${value} (use 09:00 or 09:00+08:00)`, "automation_spec");
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) {
    throw new HarnessError(`invalid daily time: ${value}`, "automation_spec");
  }
  const sign = match[3] === "-" ? -1 : 1;
  const offsetHours = match[4] ? Number(match[4]) : 0;
  const offsetMins = match[5] ? Number(match[5]) : 0;
  return {
    kind: "daily",
    at: `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`,
    offsetMinutes: sign * (offsetHours * 60 + offsetMins),
  };
}

/** Next trigger strictly after `from`. */
export function nextRunAt(spec: AutomationSpec, from: Date): Date {
  if (spec.kind === "interval") {
    return new Date(from.getTime() + spec.minutes * MINUTE);
  }
  const offset = spec.offsetMinutes * MINUTE;
  const local = new Date(from.getTime() + offset);
  const [hours, minutes] = spec.at.split(":").map(Number) as [number, number];
  let target = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), hours, minutes);
  if (target <= local.getTime()) target += DAY;
  return new Date(target - offset);
}

/** How many scheduled points fall at or before `now`, starting from `nextRunAt`. */
export function dueSlots(spec: AutomationSpec, nextRunAtDate: Date, now: Date): number {
  if (nextRunAtDate.getTime() > now.getTime()) return 0;
  if (spec.kind === "interval") {
    return 1 + Math.floor((now.getTime() - nextRunAtDate.getTime()) / (spec.minutes * MINUTE));
  }
  let count = 0;
  let cursor = nextRunAtDate;
  while (cursor.getTime() <= now.getTime() && count < 10_000) {
    count += 1;
    cursor = nextRunAt(spec, cursor);
  }
  return count;
}

export function describeSpec(spec: AutomationSpec): string {
  return spec.kind === "interval"
    ? `every ${spec.minutes}m`
    : `daily ${spec.at}${offsetLabel(spec.offsetMinutes)}`;
}

function offsetLabel(offsetMinutes: number): string {
  if (offsetMinutes === 0) return "Z";
  const sign = offsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetMinutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}
