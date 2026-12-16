import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildOpenCommand,
  desktopDirFor,
  findBrowser,
  planShortcut,
  runDesktopCommand,
} from "@harness/cli/desktop";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

let workspace: TestWorkspace;

beforeEach(() => {
  workspace = createWorkspace();
});

afterEach(() => workspace.cleanup());

async function capture(
  run: () => Promise<number>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const outWrite = process.stdout.write.bind(process.stdout);
  const errWrite = process.stderr.write.bind(process.stderr);
  (process.stdout as unknown as { write: (chunk: string) => boolean }).write = (chunk: string) => {
    stdout += chunk;
    return true;
  };
  (process.stderr as unknown as { write: (chunk: string) => boolean }).write = (chunk: string) => {
    stderr += chunk;
    return true;
  };
  try {
    const code = await run();
    return { code, stdout, stderr };
  } finally {
    process.stdout.write = outWrite;
    process.stderr.write = errWrite;
  }
}

describe("harness desktop", () => {
  it("starts the server under --no-open and launches nothing", async () => {
    const launches: Array<{ command: string; args: string[] }> = [];
    const controller = new AbortController();
    const listens: Array<{ url: string; browser?: string }> = [];

    const result = await capture(() =>
      runDesktopCommand(["--cwd", workspace.dir, "--port", "0", "--no-open"], {
        stopSignal: controller.signal,
        onListen: (info) => {
          listens.push({ url: info.url, ...(info.browser ? { browser: info.browser } : {}) });
          controller.abort();
        },
        spawnProcess: (command, args) => {
          launches.push({ command, args });
          return true;
        },
      }),
    );

    expect(result.code).toBe(0);
    expect(launches).toEqual([]);
    expect(result.stdout).toContain("window           not opened (--no-open)");
    expect(listens).toHaveLength(1);
    expect(listens[0]!.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(listens[0]!.browser).toBeUndefined();
  });

  it("opens an app window with the right command and window size", async () => {
    const launches: Array<{ command: string; args: string[] }> = [];
    const controller = new AbortController();
    const exists = (path: string): boolean => path.includes("Edge") && path.endsWith("msedge.exe");

    const result = await capture(() =>
      runDesktopCommand(["--cwd", workspace.dir, "--port", "0"], {
        platform: "win32",
        exists,
        env: { ProgramFiles: "C:\\PF", "ProgramFiles(x86)": "C:\\PF86" } as NodeJS.ProcessEnv,
        stopSignal: controller.signal,
        onListen: (info) => {
          const url = info.url;
          const target = buildOpenCommand(url, {
            platform: "win32",
            exists,
            env: { ProgramFiles: "C:\\PF", "ProgramFiles(x86)": "C:\\PF86" } as NodeJS.ProcessEnv,
          });
          expect(target).toMatchObject({ kind: "app", args: [`--app=${url}`, "--window-size=1280,860"] });
          expect(target.command.endsWith("msedge.exe")).toBe(true);
          controller.abort();
        },
        spawnProcess: (command, args) => {
          launches.push({ command, args });
          return true;
        },
      }),
    );

    expect(result.code).toBe(0);
    expect(launches).toHaveLength(1);
    expect(launches[0]!.command.endsWith("msedge.exe")).toBe(true);
    expect(launches[0]!.args[1]).toBe("--window-size=1280,860");
    expect(launches[0]!.args[0]).toMatch(/^--app=http:\/\/127\.0\.0\.1:\d+$/);
    expect(result.stdout).toContain("--window-size=1280,860");
  });

  it("prints the URL and a hint when no Chromium browser is installed", async () => {
    const controller = new AbortController();
    const launches: Array<{ command: string; args: string[] }> = [];

    expect(findBrowser({ platform: "win32", exists: () => false })).toBeUndefined();
    expect(buildOpenCommand("http://127.0.0.1:7788", { platform: "win32", exists: () => false })).toMatchObject({
      kind: "default",
      command: "cmd.exe",
    });

    const result = await capture(() =>
      runDesktopCommand(["--cwd", workspace.dir, "--port", "0"], {
        platform: "win32",
        exists: () => false,
        stopSignal: controller.signal,
        onListen: (info) => {
          expect(info.browser).toBe("default");
          controller.abort();
        },
        spawnProcess: (command, args) => {
          launches.push({ command, args });
          return false;
        },
      }),
    );

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("could not launch a browser");
    expect(result.stdout).toMatch(/harness desktop {2}http:\/\/127\.0\.0\.1:\d+/);
    expect(launches[0]!.command).toBe("cmd.exe");
  });

  it("only prints the shortcut plan unless --yes is passed", async () => {
    const desktopDir = join(workspace.dir, "Desktop");
    mkdirSync(desktopDir, { recursive: true });
    const calls: string[] = [];

    const result = await capture(() =>
      runDesktopCommand(["shortcut", "--cwd", workspace.dir, "--name", "MyHarness", "--port", "7790"], {
        desktopDir,
        runPowerShell: (script) => {
          calls.push(script);
          return { ok: true, output: "" };
        },
      }),
    );

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(join(desktopDir, "MyHarness.cmd"));
    expect(result.stdout).toContain(join(desktopDir, "MyHarness.lnk"));
    expect(result.stdout).toContain("nothing written");
    expect(result.stdout).toContain("--port 7790");
    expect(existsSync(join(desktopDir, "MyHarness.cmd"))).toBe(false);
    expect(calls).toEqual([]);
  });

  it("writes the .cmd with the port and workspace and creates the .lnk with --yes", async () => {
    const desktopDir = join(workspace.dir, "Desktop");
    const scripts: string[] = [];

    const result = await capture(() =>
      runDesktopCommand(["shortcut", "--cwd", workspace.dir, "--name", "MyHarness", "--port", "7791", "--yes"], {
        desktopDir,
        runPowerShell: (script) => {
          scripts.push(script);
          return { ok: true, output: "" };
        },
      }),
    );

    expect(result.code).toBe(0);
    const cmd = readFileSync(join(desktopDir, "MyHarness.cmd"), "utf8");
    expect(cmd).toContain('cd /d "%~dp0"');
    expect(cmd.indexOf('cd /d "%~dp0"')).toBeLessThan(cmd.indexOf(`cd /d "${workspace.dir}"`));
    expect(cmd).toContain("harness desktop --port 7791");
    expect(cmd).toContain(`cd /d "${workspace.dir}"`);
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain("WScript.Shell");
    expect(scripts[0]).toContain("MyHarness.lnk");
    expect(scripts[0]).toContain("MyHarness.cmd");

    const again = await capture(() =>
      runDesktopCommand(["shortcut", "--cwd", workspace.dir, "--name", "MyHarness", "--yes"], {
        desktopDir,
        runPowerShell: () => ({ ok: true, output: "" }),
      }),
    );
    expect(again.code).toBe(0);
    expect(again.stdout).toContain("kept the existing shortcut");
  });

  it("uses the OS desktop folder and never overwrites without --force", () => {
    const home = join(workspace.dir, "home");
    mkdirSync(join(home, "Desktop"), { recursive: true });
    const dir = desktopDirFor({ platform: "win32", homeDir: home, exists: (path) => existsSync(path) });
    expect(dir).toBe(join(home, "Desktop"));

    writeFileSync(join(dir, "MyHarness.cmd"), "old", "utf8");
    const plan = planShortcut({ name: "MyHarness", workspace: workspace.dir, port: 7788, desktopDir: dir });
    expect(plan.existing).toEqual([join(dir, "MyHarness.cmd")]);
    expect(plan.cmd).toContain(`cd /d "${workspace.dir}"`);
  });
});
