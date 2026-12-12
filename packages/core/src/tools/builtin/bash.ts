import { spawn } from "node:child_process";
import { z } from "zod";
import type { ToolDefinition } from "../../types.js";
import { inspectBashCommand } from "../bash-guard.js";

const input = z.object({
  command: z.string().min(1).describe("Shell command to run with the workspace root as cwd"),
  timeout_ms: z.number().int().min(1_000).max(120_000).optional().describe("Timeout in milliseconds (default 30000)"),
});

export type BashInput = z.infer<typeof input>;

const MAX_STREAM_BYTES = 200_000;

interface ShellResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

export function runShellCommand(
  command: string,
  options: { workspace: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<ShellResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd: options.workspace,
      shell: true,
      windowsHide: true,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let aborted = false;

    const collect = (chunk: Buffer, stream: "out" | "err") => {
      const text = chunk.toString("utf8");
      if (stream === "out") {
        stdoutBytes += chunk.length;
        if (stdout.length < MAX_STREAM_BYTES) stdout += text.slice(0, MAX_STREAM_BYTES - stdout.length);
      } else {
        stderrBytes += chunk.length;
        if (stderr.length < MAX_STREAM_BYTES) stderr += text.slice(0, MAX_STREAM_BYTES - stderr.length);
      }
    };

    child.stdout.on("data", (chunk: Buffer) => collect(chunk, "out"));
    child.stderr.on("data", (chunk: Buffer) => collect(chunk, "err"));

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, options.timeoutMs ?? 30_000);
    timer.unref?.();

    const onAbort = () => {
      aborted = true;
      child.kill("SIGTERM");
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (error) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      reject(error);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      const out = stdoutBytes > MAX_STREAM_BYTES ? `${stdout}\n[stdout truncated at ${MAX_STREAM_BYTES} bytes; total ${stdoutBytes}]` : stdout;
      const err = stderrBytes > MAX_STREAM_BYTES ? `${stderr}\n[stderr truncated at ${MAX_STREAM_BYTES} bytes; total ${stderrBytes}]` : stderr;
      resolve({ code, stdout: out, stderr: err, timedOut, aborted });
    });
  });
}

export const bashTool: ToolDefinition<BashInput> = {
  name: "bash",
  description:
    "Run a shell command with the workspace root as cwd. The command is statically checked to stay inside the workspace and always passes through the permission layer.",
  inputSchema: input,
  risk: "high",
  capabilities: ["process.exec", "fs.read", "fs.write"],
  idempotent: false,
  async execute(args, ctx) {
    const check = inspectBashCommand(args.command, ctx.workspace);
    if (!check.ok) return { content: `command rejected: ${check.reason}`, isError: true };

    const result = await runShellCommand(args.command, {
      workspace: ctx.workspace,
      ...(args.timeout_ms !== undefined ? { timeoutMs: args.timeout_ms } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });

    const parts = [`exit code: ${result.code ?? "null"}`];
    if (result.timedOut) parts.push("status: timed out");
    if (result.aborted) parts.push("status: aborted");
    if (result.stdout) parts.push(`--- stdout ---\n${result.stdout.replace(/\n$/, "")}`);
    if (result.stderr) parts.push(`--- stderr ---\n${result.stderr.replace(/\n$/, "")}`);
    if (!result.stdout && !result.stderr) parts.push("(no output)");

    return {
      content: parts.join("\n"),
      isError: result.timedOut || result.aborted || result.code !== 0,
      metadata: { exitCode: result.code, timedOut: result.timedOut, aborted: result.aborted },
    };
  },
};
