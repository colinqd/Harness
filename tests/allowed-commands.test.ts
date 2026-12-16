import { afterEach, describe, expect, it } from "vitest";
import {
  PermissionEngine,
  autoApprover,
  bashTool,
  loadConfig,
  createSafetyPolicy,
  matchAllowedCommand,
  type ApprovalPolicy,
  type AuditRecord,
  type SafetyMode,
} from "@harness/core";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

const workspaces: TestWorkspace[] = [];
afterEach(() => {
  while (workspaces.length > 0) workspaces.pop()!.cleanup();
});

interface Run {
  allowed: boolean;
  decision: string;
  allowedBy?: string;
  audit?: AuditRecord;
}

async function runCommand(
  command: string,
  options: { policy?: ApprovalPolicy; mode?: SafetyMode; allowed?: string[]; workspace?: TestWorkspace } = {},
): Promise<Run & { workspace: TestWorkspace }> {
  const workspace = options.workspace ?? createWorkspace();
  if (!options.workspace) workspaces.push(workspace);
  const records: AuditRecord[] = [];
  const approval = autoApprover(options.policy ?? "auto-read", options.mode ?? "standard", options.allowed ?? ["npm test"]);
  const engine = new PermissionEngine({
    policy: createSafetyPolicy({ mode: options.mode ?? "standard" }),
    ...(approval ? { approval } : {}),
    onAudit: (record) => records.push(record),
  });
  const result = await engine.authorize({
    tool: bashTool as never,
    input: { command },
    workspace: workspace.dir,
    callId: "call-allowed",
    sessionId: "allowed-session",
  });
  return {
    allowed: result.allowed,
    decision: result.decision,
    ...(result.allowedBy ? { allowedBy: result.allowedBy } : {}),
    audit: records.at(-1),
    workspace,
  };
}

describe("allowedCommands", () => {
  it("approves a configured command prefix and records which entry granted it", async () => {
    const result = await runCommand("npm test");
    expect(result.allowed).toBe(true);
    expect(result.allowedBy).toBe("allowedCommands[0]");
    expect(result.audit?.allowedBy).toBe("allowedCommands[0]");
    expect(result.audit?.tool).toBe("bash");
  });

  it("still matches when the call appends arguments", async () => {
    const result = await runCommand("npm test -- --watch");
    expect(result.allowed).toBe(true);
    expect(result.allowedBy).toBe("allowedCommands[0]");

    // ...but the extra words must not turn it into another program.
    const chained = await runCommand("npm test; rm -rf x");
    expect(chained.allowed).toBe(false);
  });

  it("refuses a command that composes shell syntax around the prefix", async () => {
    const chained = await runCommand("npm test; rm -rf x");
    expect(chained.allowed).toBe(false);
    const piped = await runCommand("npm test | tee out");
    expect(piped.allowed).toBe(false);
    const substituted = await runCommand("npm test $(rm -rf x)");
    expect(substituted.allowed).toBe(false);
    const redirected = await runCommand("npm test > out.log");
    expect(redirected.allowed).toBe(false);
    // A quote is not a composition: `npm test --grep "a;b"` stays a prefix match.
    expect(matchAllowedCommand('npm test --grep "a;b"', ["npm test"])?.index).toBe(0);
  });

  it("never overrides a deny rule", async () => {
    const result = await runCommand("cat .env", { allowed: ["cat .env"] });
    expect(result.decision).toBe("deny");
    expect(result.allowed).toBe(false);
    expect(result.allowedBy).toBeUndefined();
  });

  it("stays out of the way when a person is present", async () => {
    const result = await runCommand("npm test", { policy: "interactive" });
    expect(result.allowed).toBe(false);
    expect(result.audit?.reason).toContain("no approver is available");
  });

  it("reads the list from .harness/config.json and applies it", async () => {
    const workspace = createWorkspace();
    workspaces.push(workspace);
    mkdirSync(join(workspace.dir, ".harness"), { recursive: true });
    writeFileSync(
      join(workspace.dir, ".harness", "config.json"),
      JSON.stringify({ approvalPolicy: "auto-read", allowedCommands: ["npm run build", "node --test"] }),
    );
    const config = loadConfig({ workspace: workspace.dir }, {});
    expect(config.allowedCommands).toEqual(["npm run build", "node --test"]);

    const build = await runCommand("npm run build --if-present", { allowed: config.allowedCommands, workspace, policy: config.approvalPolicy });
    expect(build.allowed).toBe(true);
    const unrelated = await runCommand("npm run test", { allowed: config.allowedCommands, workspace, policy: config.approvalPolicy });
    expect(unrelated.allowed).toBe(false);
  });
});
