import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Which shell a `bash` tool call actually runs in.
 *
 * On POSIX it is `/bin/sh`. On Windows the sandbox spawns through `cmd.exe`, so a
 * command written in POSIX style (`a; b`, `$(...)`) is not a syntax error there —
 * the pieces are handed to the first program as arguments, and the model gets a
 * baffling `ls: unknown option -- ;` instead of "this shell cannot do that".
 * Everything about that difference lives here so the tool, the description and
 * the tests cannot drift apart.
 */
export interface PlatformShell {
  kind: "cmd" | "sh";
  /** What the model should call it in its own reasoning. */
  name: string;
  /** How to chain two commands in this shell. */
  separator: string;
}

export function platformShell(platform: NodeJS.Platform = process.platform): PlatformShell {
  return platform === "win32"
    ? { kind: "cmd", name: "cmd.exe", separator: "&&" }
    : { kind: "sh", name: "/bin/sh", separator: "&&" };
}

/** Command separators cmd.exe does not understand, once quoted text is removed. */
export function unsupportedPosixSyntax(command: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== "win32") return undefined;
  const bare = stripQuoted(command);
  if (bare.includes(";")) return ";";
  if (bare.includes("$(")) return "$(";
  return undefined;
}

/** Drops single/double quoted spans so quoted arguments are not mistaken for syntax. */
export function stripQuoted(command: string): string {
  let out = "";
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (quote) {
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    out += char;
  }
  return out;
}

/** The message a Windows user sees instead of a confusing argument error. */
export function posixSyntaxHint(token: string, shell: PlatformShell, posixShell?: string): string {
  const alternative = posixShell
    ? ` and retry with shell: "posix" (${posixShell})`
    : `; install Git for Windows and retry with shell: "posix" for POSIX syntax`;
  return `${shell.name} does not support '${token}' — join commands with ${shell.separator}${alternative}`;
}

/**
 * Git for Windows ships a POSIX bash; WSL's `bash.exe` is a different filesystem
 * and is deliberately not used. `HARNESS_POSIX_SHELL` overrides the search, and a
 * git found on PATH supplies its own root, so a non-standard install (D:\Programs\Git)
 * still works.
 */
export function findPosixShell(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = defaultExists,
  gitPath: string | undefined = platform === "win32" ? locateGitOnPath() : undefined,
): string | undefined {
  if (platform !== "win32") return undefined;
  if (env.HARNESS_POSIX_SHELL) return exists(env.HARNESS_POSIX_SHELL) ? env.HARNESS_POSIX_SHELL : undefined;
  const roots = [
    // `cmd\git.exe` is two levels under the install root, `mingw64\bin\git.exe` three.
    ...(gitPath ? [dirname(dirname(gitPath)), dirname(dirname(dirname(gitPath)))] : []),
    ...(env.ProgramFiles ? [`${env.ProgramFiles}\\Git`] : []),
    ...(env["ProgramFiles(x86)"] ? [`${env["ProgramFiles(x86)"]}\\Git`] : []),
    ...(env.LOCALAPPDATA ? [`${env.LOCALAPPDATA}\\Programs\\Git`] : []),
  ];
  for (const root of roots) {
    for (const relative of ["\\bin\\bash.exe", "\\usr\\bin\\bash.exe"]) {
      const candidate = `${root}${relative}`;
      if (exists(candidate)) return candidate;
    }
  }
  return undefined;
}

/** `where git` on Windows; both `cmd\git.exe` and `mingw64\bin\git.exe` live two levels under the install root. */
function locateGitOnPath(): string | undefined {
  try {
    const result = spawnSync("where", ["git"], { encoding: "utf8", timeout: 5_000, windowsHide: true });
    if (result.status !== 0 || !result.stdout) return undefined;
    const first = result.stdout.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== "");
    return first || undefined;
  } catch {
    return undefined;
  }
}

const defaultExists = (path: string): boolean => existsSync(path);

/** The tool description, so the model knows which shell it is writing for. */
export function bashDescription(
  shell: PlatformShell = platformShell(),
  posixShell: string | undefined = findPosixShell(),
): string {
  const base =
    "Run a shell command with the workspace root as cwd. The command is statically checked, passes through the permission layer, and executes through the configured SandboxBackend.";
  if (shell.kind === "cmd") {
    return [
      base,
      `Shell: cmd.exe (Windows). Join steps with ${shell.separator}; a bare ';' or '$(...)' is rejected before it runs because cmd.exe cannot parse it.`,
      posixShell
        ? `For POSIX syntax pass shell: "posix" (runs ${posixShell}).`
        : `For POSIX syntax install Git for Windows, then pass shell: "posix".`,
    ].join(" ");
  }
  return `${base} Shell: ${shell.name} (POSIX). Join steps with ${shell.separator}.`;
}
