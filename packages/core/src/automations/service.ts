import { HarnessError } from "../errors.js";

export type ServiceKind = "systemd" | "launchd" | "schtasks";

export interface ServiceOptions {
  platform: NodeJS.Platform | string;
  /** Absolute path to the node binary that will run the daemon. */
  nodePath: string;
  /** Absolute path to the harness CLI entry (dist/index.js). */
  cliPath: string;
  /** Workspace the daemon should serve. */
  workspace: string;
  intervalMs?: number;
  /** Where the daemon writes its own log; defaults to <workspace>/.harness/automations.log. */
  logPath?: string;
  /** Scheduled task / unit name. */
  name?: string;
}

export interface GeneratedService {
  kind: ServiceKind;
  filename: string;
  content: string;
}

export const DEFAULT_SERVICE_NAME = "harness-automations";

/**
 * Renders a service definition. Deliberately text-only: harness never writes to
 * /etc, /Library or the Windows task store and never asks for privileges.
 */
export function generateService(options: ServiceOptions): GeneratedService {
  const platform = options.platform;
  if (platform === "linux") return systemdUnit(options);
  if (platform === "darwin") return launchdPlist(options);
  if (platform === "win32") return schtasksScript(options);
  throw new HarnessError(
    `no service template for platform "${platform}" (supported: linux, darwin, win32)`,
    "service_platform_unsupported",
  );
}

function daemonArgs(options: ServiceOptions): string[] {
  const seconds = Math.max(1, Math.round((options.intervalMs ?? 30_000) / 1000));
  return ["auto", "daemon", "--interval", `${seconds}s`, "--cwd", options.workspace];
}

function logPath(options: ServiceOptions): string {
  return options.logPath ?? `${options.workspace}/.harness/automations.log`;
}

function quote(value: string): string {
  // systemd and launchd treat a bare path with spaces badly; quoting is always safe there.
  return `"${value.replace(/"/g, '\\"')}"`;
}

function systemdUnit(options: ServiceOptions): GeneratedService {
  const name = options.name ?? DEFAULT_SERVICE_NAME;
  const exec = [quote(options.nodePath), quote(options.cliPath), ...daemonArgs(options).map(quote)].join(" ");
  const content = [
    "[Unit]",
    `Description=harness automation daemon (${options.workspace})`,
    "After=network.target",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${options.workspace}`,
    `ExecStart=${exec}`,
    "Restart=on-failure",
    "RestartSec=5",
    "KillSignal=SIGTERM",
    "TimeoutStopSec=40",
    `StandardOutput=append:${logPath(options)}`,
    `StandardError=append:${logPath(options)}`,
    "Environment=HARNESS_AUTOMATION_SERVICE=1",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
  return { kind: "systemd", filename: `${name}.service`, content };
}

function launchdPlist(options: ServiceOptions): GeneratedService {
  const label = options.name ?? `ai.harness.${DEFAULT_SERVICE_NAME}`;
  const args = [options.nodePath, options.cliPath, ...daemonArgs(options)]
    .map((value) => `    <string>${escapeXml(value)}</string>`)
    .join("\n");
  const content = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${escapeXml(label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    args,
    "  </array>",
    "  <key>WorkingDirectory</key>",
    `  <string>${escapeXml(options.workspace)}</string>`,
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>SuccessfulExit</key>",
    "    <false/>",
    "  </dict>",
    "  <key>ThrottleInterval</key>",
    "  <integer>10</integer>",
    "  <key>StandardOutPath</key>",
    `  <string>${escapeXml(logPath(options))}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${escapeXml(logPath(options))}</string>`,
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    "    <key>HARNESS_AUTOMATION_SERVICE</key>",
    "    <string>1</string>",
    "  </dict>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
  return { kind: "launchd", filename: `${label}.plist`, content };
}

function schtasksScript(options: ServiceOptions): GeneratedService {
  const name = options.name ?? DEFAULT_SERVICE_NAME;
  const args = [options.cliPath, ...daemonArgs(options)].join(" ");
  const content = [
    "# Registers the harness automation daemon as a Scheduled Task (run in an elevated",
    "# PowerShell only if you want it to start before login; otherwise it starts at logon).",
    '$ErrorActionPreference = "Stop"',
    `$taskName = ${ps(name)}`,
    `$node = ${ps(options.nodePath)}`,
    `$arguments = ${ps(args)}`,
    `$workingDirectory = ${ps(options.workspace)}`,
    "",
    "if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {",
    "  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false",
    "}",
    "",
    "$action = New-ScheduledTaskAction -Execute $node -Argument $arguments -WorkingDirectory $workingDirectory",
    "$trigger = New-ScheduledTaskTrigger -AtLogOn",
    "$settings = New-ScheduledTaskSettingsSet -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -DontStopOnIdleEnd",
    "Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description 'harness automation daemon'",
    "",
    `Write-Host "registered task $taskName (node: $node, cwd: $workingDirectory)"`,
    "",
  ].join("\r\n");
  return { kind: "schtasks", filename: `${name}.ps1`, content };
}

function ps(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
