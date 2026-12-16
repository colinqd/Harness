import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { z } from "zod";
import { createDefaultSandboxBackend } from "../../sandbox/factory.js";
import { SandboxManager } from "../../sandbox/manager.js";
import type { SandboxBackend, SandboxExecResult } from "../../sandbox/types.js";
import type { ToolDefinition } from "../../types.js";
import { inspectBashCommand, touchesProtectedSafetyPath } from "../bash-guard.js";
import { bashDescription, findPosixShell, platformShell, posixSyntaxHint, unsupportedPosixSyntax } from "../shell.js";

const input = z.object({
  command: z.string().min(1).describe("Shell command to run with the workspace root as cwd"),
  timeout_ms: z.number().int().min(1_000).max(120_000).optional().describe("Timeout in milliseconds (default 30000)"),
  shell: z
    .enum(["platform", "posix"])
    .optional()
    .describe('Which shell to use: "platform" (default: cmd.exe on Windows, /bin/sh elsewhere) or "posix" (Git Bash on Windows)'),
});

export type BashInput = z.infer<typeof input>;

export interface ShellResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
  spillPaths: { stdout?: string; stderr?: string };
  killedTree: boolean;
}

/** Compatibility wrapper for callers that only need the legacy shell result shape. */
export async function runShellCommand(
  command: string,
  options: { workspace: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<ShellResult> {
  const backend = createDefaultSandboxBackend(options.workspace);
  const result = await new SandboxManager(backend).exec({
    command,
    cwd: options.workspace,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return toShellResult(result);
}

export const bashTool: ToolDefinition<BashInput> = {
  name: "bash",
  description: bashDescription(),
  inputSchema: input,
  risk: "high",
  capabilities: ["process.exec", "fs.read", "fs.write"],
  idempotent: false,
  async execute(args, ctx) {
    if (touchesProtectedSafetyPath(args.command)) {
      return { content: "refusing to run a command that touches the safety config or session audit log", isError: true };
    }
    if (ctx.safetyMode !== "off") {
      const check = inspectBashCommand(args.command, ctx.workspace);
      if (!check.ok) return { content: `command rejected: ${check.reason}`, isError: true };
    }

    // Reject POSIX syntax on cmd.exe before spawning: the alternative is the model
    // reading `ls: unknown option -- ;` and guessing wrong about the shell.
    const shellKind = args.shell ?? "platform";
    const hostShell = platformShell();
    const posixShell = hostShell.kind === "cmd" ? findPosixShell() : undefined;
    if (shellKind === "platform" && hostShell.kind === "cmd") {
      const token = unsupportedPosixSyntax(args.command);
      if (token) {
        return {
          content: posixSyntaxHint(token, hostShell, posixShell),
          isError: true,
          metadata: { shell: hostShell.name, rejected: "posix_syntax", token },
        };
      }
    }
    if (shellKind === "posix" && hostShell.kind === "cmd" && !posixShell) {
      return {
        content:
          'shell: "posix" needs Git for Windows (bash.exe) or HARNESS_POSIX_SHELL pointing at a POSIX shell; none was found',
        isError: true,
        metadata: { shell: "posix", available: false },
      };
    }

    const sandbox: SandboxBackend =
      ctx.sandbox ?? createDefaultSandboxBackend(ctx.workspace);
    const managedSandbox = new SandboxManager(sandbox);
    // A POSIX command on Windows runs through Git Bash. The command goes into a
    // script inside the workspace and bash is put on PATH by the request env, so the
    // sandbox's own jail checks (no absolute paths) stay untouched.
    const posixRun = posixShell && shellKind === "posix" ? writePosixScript(ctx.workspace, args.command) : undefined;
    const command = posixRun ? `bash "${posixRun.relative}"` : args.command;
    let result: SandboxExecResult;
    try {
      result = await managedSandbox.exec({
        command,
        cwd: ctx.workspace,
        timeoutMs: args.timeout_ms ?? 30_000,
        network: ctx.safetyMode === "strict" ? "deny" : "allow",
        ...(ctx.safetyMode === "strict" ? { minimumEnforcement: "full" as const } : {}),
        overflowDir: ctx.overflowDir,
        label: `bash-${Date.now().toString(36)}`,
        ...(posixRun ? { env: { PATH: posixRun.path } } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { content: `sandbox rejected: ${message}`, isError: true };
    } finally {
      if (posixRun) rmSync(posixRun.absolute, { force: true });
    }

    const usedShell = posixRun ? (posixShell as string) : hostShell.name;
    const parts = [`exit code: ${result.exitCode ?? "null"}`];
    if (result.timedOut) parts.push("status: timed out; process tree killed");
    if (result.aborted) parts.push("status: aborted; process tree killed");
    if (result.truncated) parts.push("status: output truncated; full output saved");
    if (result.stdout) parts.push(`--- stdout ---\n${result.stdout.replace(/\n$/, "")}`);
    if (result.stderr) parts.push(`--- stderr ---\n${result.stderr.replace(/\n$/, "")}`);
    if (!result.stdout && !result.stderr) parts.push("(no output)");

    return {
      content: parts.join("\n"),
      isError: result.timedOut || result.aborted || result.exitCode !== 0,
      metadata: {
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        aborted: result.aborted,
        truncated: result.truncated,
        spillPaths: result.spillPaths,
        killedTree: result.killedTree,
        durationMs: result.durationMs,
        networkEnforced: result.networkEnforced,
        sandbox: sandbox.name,
        sandboxEnforcement: sandbox.capabilities.enforcement,
        safetyMode: ctx.safetyMode ?? "standard",
        shell: usedShell,
      },
    };
  },
};

/**
 * Writes the command as a script inside the workspace and puts the shell's own
 * directory first on PATH: the sandbox never sees an absolute path, and cmd.exe
 * never parses the command.
 */
function writePosixScript(workspace: string, command: string): { absolute: string; relative: string; path: string } {
  const dir = join(workspace, ".harness", "tmp");
  mkdirSync(dir, { recursive: true });
  const relative = join(".harness", "tmp", `posix-${randomUUID()}.sh`);
  const absolute = join(workspace, relative);
  writeFileSync(absolute, `${command}\n`, "utf8");
  const shellDir = dirname(findPosixShell() ?? "");
  const path = [shellDir, dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter);
  return { absolute, relative, path };
}

function toShellResult(result: SandboxExecResult): ShellResult {
  return {
    code: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    timedOut: result.timedOut,
    aborted: result.aborted,
    truncated: result.truncated,
    spillPaths: result.spillPaths,
    killedTree: result.killedTree,
  };
}
