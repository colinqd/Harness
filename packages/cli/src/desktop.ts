import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { startBoardServer } from "./web/server.js";
import { createWriteToken } from "./web.js";

export const DESKTOP_USAGE = [
  "usage: harness desktop [--port 7788] [--cwd <dir>] [--allow-write] [--no-open]",
  "       harness desktop shortcut [--name MyHarness] [--port 7788] [--cwd <dir>] [--yes] [--force]",
  "",
  "  desktop           start the board and open it in an app window",
  "                    (msedge/chrome --app=<url> --window-size=1280,860; falls back to the",
  "                    default browser and always prints the URL). Ctrl+C stops the server.",
  "  --allow-write     same console as `harness web --allow-write` (one-time token in the URL)",
  "  --no-open         start the server only; nothing is launched",
  "",
  "  shortcut          print the .cmd + .lnk it would create on the Desktop; with --yes it",
  "                    writes them (never overwrites an existing file unless --force).",
  "",
].join("\n");

const EXIT = { ok: 0, task: 1, usage: 2, environment: 3 } as const;

export interface BrowserTarget {
  kind: "app" | "default";
  command: string;
  args: string[];
}

export interface DesktopDeps {
  cwd?: string;
  stopSignal?: AbortSignal;
  onListen?: (info: { host: string; port: number; url: string; token?: string; browser?: string }) => void;
  /** Test seams: never launch or shell out from a unit test. */
  spawnProcess?: (command: string, args: string[], options: { detached: boolean; stdio: "ignore" }) => boolean;
  exists?: (path: string) => boolean;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  /** Where the shortcut goes; defaults to the OS desktop folder. */
  desktopDir?: string;
  runPowerShell?: (script: string) => { ok: boolean; output: string };
}

const WINDOW_SIZE = "1280,860";

/** Edge and Chrome are tried in that order; anything else means "use the default browser". */
export function findBrowser(
  deps: Pick<DesktopDeps, "platform" | "exists" | "env"> = {},
): { kind: "app"; command: string } | undefined {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const exists = deps.exists ?? existsSync;
  const candidates: string[] = [];

  if (platform === "win32") {
    const programFiles = env.ProgramFiles ?? "C:\\Program Files";
    const programFilesX86 = env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    candidates.push(
      join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      join(env.LOCALAPPDATA ?? "", "Google", "Chrome", "Application", "chrome.exe"),
    );
  } else if (platform === "darwin") {
    candidates.push(
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    );
  }

  for (const candidate of candidates) {
    if (candidate !== "" && exists(candidate)) return { kind: "app", command: candidate };
  }
  return undefined;
}

export function buildOpenCommand(
  url: string,
  deps: Pick<DesktopDeps, "platform" | "exists" | "env"> = {},
): BrowserTarget {
  const platform = deps.platform ?? process.platform;
  const browser = findBrowser(deps);
  if (browser) return { kind: "app", command: browser.command, args: [`--app=${url}`, `--window-size=${WINDOW_SIZE}`] };
  if (platform === "win32") return { kind: "default", command: "cmd.exe", args: ["/c", "start", "", url] };
  if (platform === "darwin") return { kind: "default", command: "open", args: [url] };
  return { kind: "default", command: "xdg-open", args: [url] };
}

function defaultSpawn(command: string, args: string[]): boolean {
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.on("error", () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export interface ShortcutPlan {
  name: string;
  desktopDir: string;
  cmdPath: string;
  lnkPath: string;
  cmd: string;
  lnkScript: string;
  existing: string[];
}

export function desktopDirFor(
  deps: Pick<DesktopDeps, "desktopDir" | "homeDir" | "platform" | "env" | "exists"> = {},
): string {
  if (deps.desktopDir) return deps.desktopDir;
  const platform = deps.platform ?? process.platform;
  const home = deps.homeDir ?? homedir();
  if (platform === "win32") {
    const env = deps.env ?? process.env;
    const candidates = [join(home, "Desktop"), join(home, "OneDrive", "Desktop"), join(home, "OneDrive", "桌面")];
    if (env.OneDrive) candidates.push(join(env.OneDrive, "Desktop"), join(env.OneDrive, "桌面"));
    const exists = deps.exists ?? existsSync;
    return candidates.find((candidate) => exists(candidate)) ?? join(home, "Desktop");
  }
  return join(home, "Desktop");
}

export function planShortcut(input: {
  name: string;
  workspace: string;
  port: number;
  desktopDir: string;
  exists?: (path: string) => boolean;
}): ShortcutPlan {
  const name = input.name.trim() === "" ? "MyHarness" : input.name.trim();
  const cmdPath = join(input.desktopDir, `${name}.cmd`);
  const lnkPath = join(input.desktopDir, `${name}.lnk`);
  const cmd = [
    "@echo off",
    "rem Generated by harness desktop shortcut",
    `cd /d "%~dp0"`,
    `cd /d "${input.workspace}"`,
    `harness desktop --port ${input.port} --cwd "${input.workspace}"`,
    "pause",
    "",
  ].join("\r\n");
  const lnkScript = [
    `$shell = New-Object -ComObject WScript.Shell`,
    `$link = $shell.CreateShortcut("${lnkPath.replace(/"/g, '`"')}")`,
    `$link.TargetPath = "${cmdPath.replace(/"/g, '`"')}"`,
    `$link.WorkingDirectory = "${input.workspace.replace(/"/g, '`"')}"`,
    `$link.Description = "harness desktop"`,
    `$link.IconLocation = "%SystemRoot%\\System32\\shell32.dll,13"`,
    `$link.Save()`,
  ].join("\r\n");
  const exists = input.exists ?? existsSync;
  return {
    name,
    desktopDir: input.desktopDir,
    cmdPath,
    lnkPath,
    cmd,
    lnkScript,
    existing: [cmdPath, lnkPath].filter((path) => exists(path)),
  };
}

function defaultPowerShell(script: string): { ok: boolean; output: string } {
  const result = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
  });
  return {
    ok: result.status === 0,
    output: (result.stderr || result.stdout || "").trim(),
  };
}

export async function runDesktopCommand(argv: string[], deps: DesktopDeps = {}): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(DESKTOP_USAGE);
    return EXIT.ok;
  }
  if (argv[0] === "shortcut") return runShortcutCommand(argv.slice(1), deps);

  let port = 7788;
  let cwd = deps.cwd ?? process.cwd();
  let allowWrite = false;
  let open = true;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--allow-write") {
      allowWrite = true;
      continue;
    }
    if (token === "--no-open") {
      open = false;
      continue;
    }
    if (token === "--port" || token.startsWith("--port=")) {
      const value = token.includes("=") ? token.slice(token.indexOf("=") + 1) : argv[(index += 1)];
      if (!value) {
        process.stderr.write(`error: --port requires a number\n\n${DESKTOP_USAGE}`);
        return EXIT.usage;
      }
      port = Number(value);
      if (!Number.isInteger(port) || port < 0 || port > 65_535) {
        process.stderr.write(`error: --port must be an integer between 0 and 65535, got ${value}\n`);
        return EXIT.usage;
      }
      continue;
    }
    if (token === "--cwd" || token.startsWith("--cwd=")) {
      const value = token.includes("=") ? token.slice(token.indexOf("=") + 1) : argv[(index += 1)];
      if (!value) {
        process.stderr.write(`error: --cwd requires a path\n\n${DESKTOP_USAGE}`);
        return EXIT.usage;
      }
      cwd = value;
      continue;
    }
    process.stderr.write(`error: unknown option ${token}\n\n${DESKTOP_USAGE}`);
    return EXIT.usage;
  }

  const workspace = resolve(cwd);
  const writeToken = allowWrite ? createWriteToken() : undefined;

  let board;
  try {
    board = await startBoardServer({ workspace, port, ...(writeToken ? { writeToken } : {}) });
  } catch (error) {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT.environment;
  }

  const url = writeToken ? `${board.url}/?token=${writeToken}` : board.url;
  const target = open ? buildOpenCommand(url, deps) : undefined;
  const launched = target ? (deps.spawnProcess ?? defaultSpawn)(target.command, target.args, { detached: true, stdio: "ignore" }) : false;

  process.stdout.write(
    [
      `harness desktop  ${url}`,
      `workspace        ${workspace}`,
      `mode             ${board.writable ? "read + write (token in the URL)" : "read-only"}`,
      open
        ? launched
          ? target!.kind === "app"
            ? `window           ${target!.command} --app=<url> --window-size=${WINDOW_SIZE}`
            : `window           default browser (${target!.command})`
          : "window           could not launch a browser; open the URL above by hand"
        : "window           not opened (--no-open)",
      "stop             Ctrl+C closes the server and the window",
      "",
    ].join("\n"),
  );
  deps.onListen?.({
    host: board.host,
    port: board.port,
    url: board.url,
    ...(writeToken ? { token: writeToken } : {}),
    ...(target ? { browser: target.kind === "app" ? target.command : "default" } : {}),
  });

  const stopSignal = deps.stopSignal;
  if (stopSignal) {
    await new Promise<void>((resolveStop) => {
      if (stopSignal.aborted) resolveStop();
      else stopSignal.addEventListener("abort", () => resolveStop(), { once: true });
    });
    await board.close();
    return EXIT.ok;
  }

  await new Promise<void>((resolveStop) => {
    const stop = (): void => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolveStop();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
  await board.close();
  return EXIT.ok;
}

async function runShortcutCommand(argv: string[], deps: DesktopDeps): Promise<number> {
  let name = "MyHarness";
  let port = 7788;
  let cwd = deps.cwd ?? process.cwd();
  let yes = false;
  let force = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--yes" || token === "-y") {
      yes = true;
      continue;
    }
    if (token === "--force") {
      force = true;
      continue;
    }
    if (token === "--name" || token.startsWith("--name=")) {
      const value = token.includes("=") ? token.slice(token.indexOf("=") + 1) : argv[(index += 1)];
      if (!value) {
        process.stderr.write(`error: --name requires a value\n\n${DESKTOP_USAGE}`);
        return EXIT.usage;
      }
      name = value;
      continue;
    }
    if (token === "--port" || token.startsWith("--port=")) {
      const value = token.includes("=") ? token.slice(token.indexOf("=") + 1) : argv[(index += 1)];
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) {
        process.stderr.write(`error: --port must be an integer between 0 and 65535\n`);
        return EXIT.usage;
      }
      port = parsed;
      continue;
    }
    if (token === "--cwd" || token.startsWith("--cwd=")) {
      const value = token.includes("=") ? token.slice(token.indexOf("=") + 1) : argv[(index += 1)];
      if (!value) {
        process.stderr.write(`error: --cwd requires a path\n\n${DESKTOP_USAGE}`);
        return EXIT.usage;
      }
      cwd = value;
      continue;
    }
    process.stderr.write(`error: unknown option ${token}\n\n${DESKTOP_USAGE}`);
    return EXIT.usage;
  }

  const workspace = resolve(cwd);
  const desktopDir = desktopDirFor(deps);
  const plan = planShortcut({
    name,
    workspace,
    port,
    desktopDir,
    ...(deps.exists ? { exists: deps.exists } : {}),
  });

  const lines = [
    `shortcut         ${plan.name}`,
    `desktop          ${plan.desktopDir}`,
    `cmd              ${plan.cmdPath}`,
    `lnk              ${plan.lnkPath}`,
    ...(plan.existing.length > 0 ? [`exists           ${plan.existing.join(", ")} (not overwritten)`] : []),
    "",
    "--- .cmd ---",
    plan.cmd,
    "",
  ];

  if (!yes) {
    process.stdout.write([...lines, "nothing written: pass --yes to create these files.", ""].join("\n"));
    return EXIT.ok;
  }

  const blocked = plan.existing.length > 0 && !force;
  try {
    mkdirSync(desktopDir, { recursive: true });
    if (!blocked) {
      writeFileSync(plan.cmdPath, plan.cmd, "utf8");
      const runner = deps.runPowerShell ?? defaultPowerShell;
      const result = runner(plan.lnkScript);
      if (!result.ok) {
        process.stderr.write(`warning: could not create the .lnk: ${result.output || "powershell failed"}\n`);
        process.stdout.write([...lines, `wrote ${plan.cmdPath} (shortcut creation failed)`, ""].join("\n"));
        return EXIT.task;
      }
    }
  } catch (error) {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT.task;
  }

  process.stdout.write(
    [
      ...lines,
      blocked
        ? "kept the existing shortcut; pass --force to overwrite."
        : `wrote ${plan.cmdPath} and ${plan.lnkPath}`,
      "",
    ].join("\n"),
  );
  return EXIT.ok;
}
