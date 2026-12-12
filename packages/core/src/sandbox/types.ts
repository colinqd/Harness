export type SandboxNetworkMode = "allow" | "deny";

export type SandboxEnforcement = "full" | "partial" | "none";

export interface SandboxCapabilities {
  /** How the backend bounds filesystem writes. */
  fsBoundary: "workspace-realpath" | "none";
  processTreeKill: boolean;
  envWhitelist: boolean;
  network: "none" | "proxy" | "namespace";
  /** full = kernel isolation; partial = process/policy controls only; none = no controls. */
  enforcement: SandboxEnforcement;
}

export interface SandboxExecRequest {
  command: string;
  /** Defaults to the backend workspace. Resolved and realpath-checked before spawn. */
  cwd?: string;
  timeoutMs?: number;
  /** Explicit additions to the whitelisted environment. Secrets should not be passed. */
  env?: Record<string, string>;
  network?: SandboxNetworkMode;
  signal?: AbortSignal;
  /** Directory for full stdout/stderr when the returned output is truncated. */
  overflowDir?: string;
  /** Stable label used in spill file names. */
  label?: string;
}

export interface SandboxExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
  spillPaths: { stdout?: string; stderr?: string };
  pid?: number;
  killedTree: boolean;
  networkEnforced: boolean;
}

export interface SandboxBackend {
  readonly name: string;
  readonly capabilities: SandboxCapabilities;
  exec(request: SandboxExecRequest): Promise<SandboxExecResult>;
}
