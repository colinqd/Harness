/**
 * `harness replay`, `harness fork` and `harness diff`: read a finished thread,
 * start a second attempt from part of it, and compare two attempts.
 *
 * Replay never writes. Fork writes a new thread and a new worktree and leaves the
 * source untouched. Diff reads both and says where they stop agreeing.
 */
import { resolve } from "node:path";
import { HarnessError, ThreadRuntime, diffReplays, replayThread, type ReplayStep, type ReplayView } from "@harness/core";
import { EXIT, writeJsonLine } from "./exit.js";
import { loadConfig } from "@harness/core";

export const TRACE_USAGE = [
  "replay / fork / diff:",
  '  harness replay <threadId> [--step N] [--json]   read a thread log as turns and steps',
  "  harness fork <threadId> --at <seq>              copy a thread into a new one you can continue",
  "  harness diff <threadA> <threadB> [--json]       first place two runs disagree",
  "",
  "  replay is read-only. fork refuses a running thread and writes forked_from.",
  "",
].join("\n");

export interface TraceCommandDeps {
  env?: NodeJS.ProcessEnv;
}

function flagValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

function runtime(workspace: string, deps: TraceCommandDeps): ThreadRuntime {
  const config = loadConfig({ workspace: resolve(workspace) }, deps.env ?? process.env);
  return new ThreadRuntime({
    workspaceRoot: config.workspace,
    approvalPolicy: config.approvalPolicy,
    sessionDir: config.sessionDir,
  });
}

function view(runtime: ThreadRuntime, threadId: string): ReplayView {
  const thread = runtime.getThread(threadId);
  return replayThread({ events: thread.events, sessionEvents: runtime.sessionEventsFor(threadId) });
}

function stepLine(step: ReplayStep): string {
  const status = step.ok === undefined ? "?" : step.ok ? "ok" : "failed";
  const duration = step.durationMs === undefined ? "" : ` ${step.durationMs}ms`;
  const detail = step.detail === undefined ? "" : ` ${step.detail}`;
  return `  ${String(step.index).padStart(2)}. ${step.tool}${detail} → ${status}${duration}`;
}

export function renderReplay(replay: ReplayView): string {
  const lines: string[] = [`thread  ${replay.threadId}`, `title   ${replay.title}`, `model   ${replay.model}`];
  if (replay.turns.length === 0) lines.push("", "(no events recorded)");
  for (const turn of replay.turns) {
    lines.push("", `turn ${turn.index} · ${turn.at} · ${turn.title}`);
    for (const step of turn.steps) lines.push(stepLine(step));
    for (const note of turn.notes) lines.push(`     [${note.kind}] ${note.text.replace(/\s+/g, " ").slice(0, 200)}`);
  }
  return `${lines.join("\n")}\n`;
}

export function renderStep(replay: ReplayView, index: number): string {
  const step = replay.turns.flatMap((turn) => turn.steps).find((candidate) => candidate.index === index);
  if (!step) {
    throw new HarnessError(`no step ${index}: this thread recorded ${replay.steps} step(s)`, "trace_no_step");
  }
  const lines = [
    `step    ${step.index} · ${step.at} · ${step.tool}`,
    `status  ${step.ok === undefined ? "no result recorded" : step.ok ? "ok" : "failed"}`,
    ...(step.durationMs === undefined ? [] : [`time    ${step.durationMs}ms`]),
    "input:",
    ...JSON.stringify(step.input, null, 2).split("\n").map((line) => `  ${line}`),
    "output:",
    ...(step.output ?? "(no output recorded)").split("\n").map((line) => `  ${line}`),
  ];
  return `${lines.join("\n")}\n`;
}

export async function runReplayCommand(argv: string[], deps: TraceCommandDeps = {}): Promise<number> {
  const positional = argv.filter((value) => !value.startsWith("--"));
  const threadId = positional[0];
  if (!threadId) {
    process.stderr.write(`error: replay requires a thread id\n\n${TRACE_USAGE}`);
    return EXIT.usage;
  }
  const at = flagValue(argv, "--cwd") ?? process.cwd();
  const stepArg = flagValue(argv, "--step");
  try {
    const replay = view(runtime(at, deps), threadId);
    if (stepArg !== undefined) {
      const index = Number(stepArg);
      if (!Number.isInteger(index)) {
        process.stderr.write(`error: --step needs a number, got ${stepArg}\n`);
        return EXIT.usage;
      }
      if (argv.includes("--json")) {
        writeJsonLine({ thread: threadId, step: replay.turns.flatMap((turn) => turn.steps).find((candidate) => candidate.index === index) });
      } else {
        process.stdout.write(renderStep(replay, index));
      }
      return EXIT.ok;
    }
    if (argv.includes("--json")) writeJsonLine(replay);
    else process.stdout.write(renderReplay(replay));
    return EXIT.ok;
  } catch (error) {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT.task;
  }
}

export async function runForkCommand(argv: string[], deps: TraceCommandDeps = {}): Promise<number> {
  const positional = argv.filter((value) => !value.startsWith("--"));
  const threadId = positional[0];
  const atRaw = flagValue(argv, "--at");
  if (!threadId || atRaw === undefined) {
    process.stderr.write(`error: fork requires a thread id and --at <seq>\n\n${TRACE_USAGE}`);
    return EXIT.usage;
  }
  const at = Number(atRaw);
  if (!Number.isInteger(at)) {
    process.stderr.write(`error: --at needs a seq number, got ${atRaw}\n`);
    return EXIT.usage;
  }
  const workspace = flagValue(argv, "--cwd") ?? process.cwd();
  try {
    const forked = await runtime(workspace, deps).fork(threadId, { at });
    const start = forked.startEvent();
    if (argv.includes("--json")) {
      writeJsonLine({ thread: forked.id, forkedFrom: start?.forkedFrom, workspace: forked.workspace, events: forked.events.length });
    } else {
      process.stdout.write(
        [
          `forked   ${threadId} @${at} → ${forked.id}`,
          `workspace ${forked.workspace} (${start?.workspaceKind ?? "directory"})`,
          `events   ${forked.events.length}`,
          `continue harness thread send ${forked.id} "..."`,
          "",
        ].join("\n"),
      );
    }
    return EXIT.ok;
  } catch (error) {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT.task;
  }
}

export async function runDiffCommand(argv: string[], deps: TraceCommandDeps = {}): Promise<number> {
  const positional = argv.filter((value) => !value.startsWith("--"));
  const [leftId, rightId] = positional;
  if (!leftId || !rightId) {
    process.stderr.write(`error: diff requires two thread ids\n\n${TRACE_USAGE}`);
    return EXIT.usage;
  }
  const workspace = flagValue(argv, "--cwd") ?? process.cwd();
  try {
    const runtimeFor = runtime(workspace, deps);
    const divergence = diffReplays(view(runtimeFor, leftId), view(runtimeFor, rightId));
    if (argv.includes("--json")) {
      writeJsonLine({ left: leftId, right: rightId, divergence });
    } else if (divergence.kind === "none") {
      process.stdout.write(`${leftId} and ${rightId} recorded the same steps and the same outcome\n`);
    } else if (divergence.kind === "outcome") {
      process.stdout.write(
        [`steps    identical`, `outcome  ${leftId}: ${divergence.left}`, `         ${rightId}: ${divergence.right}`, ""].join("\n"),
      );
    } else {
      process.stdout.write(
        [
          `first divergence at step ${divergence.index}`,
          `  ${leftId}: ${divergence.left}`,
          `  ${rightId}: ${divergence.right}`,
          "",
        ].join("\n"),
      );
    }
    return EXIT.ok;
  } catch (error) {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT.task;
  }
}
