import { HarnessError } from "../errors.js";
import {
  CREW_ERROR_CODES,
  crewAskSchema,
  crewReportSchema,
  crewTaskSchema,
  type CrewAsk,
  type CrewOwnerState,
  type CrewReport,
  type CrewTask,
} from "./types.js";

const TARGET_PATTERNS: RegExp[] = [
  /\b[\w./-]+\.[a-z][a-z0-9]{0,3}\b/i,
  /(?:^|[\s(（`"'[])(?:\.{1,2}\/|[\w-]+\/)[\w./*-]+/,
  /`[^`\n]+`/,
  /\b(pnpm|npm|npx|node|git|vitest|tsc|curl|gh|docker|make)\b/i,
  /\b(GET|POST|PUT|PATCH|DELETE)\s+\/\S*/i,
  /\b\d+(?:\.\d+)?\s*(?:%|ms|秒|毫秒|条|个|行|次|KB|MB|GB|tokens?)/i,
  /["「『][^"」』\n]{1,60}["」』]/,
  /\b(README|CHANGELOG|AGENTS|CREW)(?:\.md)?\b/,
];

const CONDITION_PATTERNS: RegExp[] = [
  /全绿|通过|失败|报错|无报错|不报错|存在|不存在|包含|不含|输出|返回|等于|相等|一致|生成|写入|退出码|无错误|没有错误|可运行/,
  /[<>≤≥]=?\s*\d/,
  /(?:至少|至多|不超过|不低于|不高于|大于|小于)/,
  /\b(pass(?:es)?|fail(?:s)?|green|red|contains?|returns?|exits?|equals?|matches|exists?|absent)\b/i,
  /\b\d+\s+(?:errors?|failures?|warnings?)\b/i,
  /\b0\s+(?:errors?|failures?)\b/i,
];

/** A criterion is decidable only when it names an observable target and a verifiable condition. */
export function isDecidableCriterion(criterion: string): boolean {
  const text = criterion.trim();
  if (text.length === 0) return false;
  return TARGET_PATTERNS.some((pattern) => pattern.test(text)) && CONDITION_PATTERNS.some((pattern) => pattern.test(text));
}

export function validateTask(input: unknown): CrewTask {
  if (typeof input !== "object" || input === null) {
    throw new HarnessError("invalid task: expected an object", CREW_ERROR_CODES.taskInvalid);
  }
  const raw = input as { goal?: unknown; done_criteria?: unknown };
  if (typeof raw.goal !== "string" || raw.goal.trim().length === 0) {
    throw new HarnessError("invalid task: goal is required", CREW_ERROR_CODES.taskMissingGoal);
  }
  if (!Array.isArray(raw.done_criteria) || raw.done_criteria.length === 0) {
    throw new HarnessError(
      "invalid task: done_criteria must contain at least one item",
      CREW_ERROR_CODES.taskMissingCriteria,
    );
  }
  for (const [index, criterion] of raw.done_criteria.entries()) {
    if (typeof criterion !== "string") {
      throw new HarnessError(`invalid task: done_criteria[${index}] must be a string`, CREW_ERROR_CODES.taskInvalid);
    }
    if (!isDecidableCriterion(criterion)) {
      throw new HarnessError(
        `invalid task: done_criteria[${index}] is not decidable: "${criterion}" ` +
          "(name an observable target and a verifiable condition, e.g. \"tests/foo.test.ts 全绿\")",
        CREW_ERROR_CODES.taskVagueCriterion,
      );
    }
  }
  const parsed = crewTaskSchema.safeParse(input);
  if (!parsed.success) {
    throw new HarnessError(`invalid task: ${formatIssues(parsed.error)}`, CREW_ERROR_CODES.taskInvalid);
  }
  return parsed.data;
}

export function validateAsk(input: unknown): CrewAsk {
  const parsed = crewAskSchema.safeParse(input);
  if (!parsed.success) {
    throw new HarnessError(`invalid ask: ${formatIssues(parsed.error)}`, CREW_ERROR_CODES.askInvalid);
  }
  const ask = parsed.data;
  const labels = new Set(ask.options.map((option) => option.label));
  if (labels.size !== ask.options.length) {
    throw new HarnessError("invalid ask: option labels must be unique", CREW_ERROR_CODES.askInvalid);
  }
  if (ask.options.length >= 2 && ask.recommended === undefined) {
    throw new HarnessError(
      `invalid ask: recommended is required when there are ${ask.options.length} options`,
      CREW_ERROR_CODES.askMissingRecommended,
    );
  }
  if (ask.recommended !== undefined && ask.recommended >= ask.options.length) {
    throw new HarnessError(
      `invalid ask: recommended index ${ask.recommended} is out of range (${ask.options.length} options)`,
      CREW_ERROR_CODES.askInvalidRecommended,
    );
  }
  return ask;
}

const BURIED_ASK_END = /[?？]\s*$/;

export function validateReport(input: unknown): CrewReport {
  const parsed = crewReportSchema.safeParse(input);
  if (!parsed.success) {
    throw new HarnessError(`invalid report: ${formatIssues(parsed.error)}`, CREW_ERROR_CODES.reportInvalid);
  }
  const report = parsed.data;
  for (const ask of report.asks) validateAsk(ask);
  if (BURIED_ASK_END.test(report.conclusion)) {
    throw new HarnessError(
      "invalid report: conclusion must not end with a question; use asks[] so the parent can decide or escalate",
      CREW_ERROR_CODES.reportBuriedAsk,
    );
  }
  for (const item of report.needs_parent) {
    if (BURIED_ASK_END.test(item)) {
      throw new HarnessError(
        `invalid report: needs_parent item must not end with a question: "${item}"; use asks[]`,
        CREW_ERROR_CODES.reportBuriedAsk,
      );
    }
  }
  return report;
}

export function claimOwnership(state: CrewOwnerState, claimant: string): CrewOwnerState {
  const name = claimant.trim();
  if (name.length === 0) {
    throw new HarnessError("invalid owner: claimant must not be empty", CREW_ERROR_CODES.ownerInvalid);
  }
  if (state.owner === undefined) return { ...state, owner: name };
  if (state.owner === name) return state;
  throw new HarnessError(
    `unit ${state.unitId} is owned by "${state.owner}"; "${name}" must not write until ownership is transferred`,
    CREW_ERROR_CODES.ownerConflict,
  );
}

export function transferOwnership(args: { state: CrewOwnerState; from: string; to: string }): CrewOwnerState {
  const target = args.to.trim();
  if (target.length === 0) {
    throw new HarnessError("invalid owner: transfer target must not be empty", CREW_ERROR_CODES.ownerInvalid);
  }
  if (args.state.owner === undefined) {
    throw new HarnessError(
      `unit ${args.state.unitId} has no owner; claim it instead of transferring`,
      CREW_ERROR_CODES.ownerConflict,
    );
  }
  if (args.state.owner !== args.from) {
    throw new HarnessError(
      `unit ${args.state.unitId} is owned by "${args.state.owner}", not "${args.from}"`,
      CREW_ERROR_CODES.ownerConflict,
    );
  }
  return { ...args.state, owner: target };
}

function formatIssues(error: { issues: Array<{ path: PropertyKey[]; message: string }> }): string {
  return error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ");
}
