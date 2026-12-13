import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MockProvider,
  SessionStore,
  SubagentPool,
  readArtifact,
  validateArtifact,
} from "@harness/core";
import { createWorkspace, testConfig, type TestWorkspace } from "./helpers.js";

function textTurn(text: string) {
  return { message: { role: "assistant" as const, content: [{ type: "text" as const, text }] } };
}

function toolTurn(name: string, id: string, input: Record<string, unknown>) {
  return {
    message: {
      role: "assistant" as const,
      content: [{ type: "tool_call" as const, id, name, input }],
    },
  };
}

describe("artifacts", () => {
  let workspace: TestWorkspace;
  let config: ReturnType<typeof testConfig>;

  beforeEach(() => {
    workspace = createWorkspace();
    config = testConfig(workspace.dir);
  });

  afterEach(() => workspace.cleanup());

  it("records an artifact from a subagent report and lets the parent read it", async () => {
    writeFileSync(join(workspace.dir, "notes.md"), "artifact body\n");
    const provider = new MockProvider({
      turns: [
        toolTurn("report_artifact", "artifact-1", { path: "notes.md", kind: "report" }),
        textTurn("attached the notes"),
      ],
    });
    const pool = new SubagentPool({
      config,
      provider,
      sessionStore: new SessionStore(config.sessionDir),
    });

    const result = await pool.spawn(
      { task: "write notes", done_criteria: ["notes.md 存在"] },
      { parentDepth: 0 },
    );

    expect(result.failed).toBe(false);
    expect(result.report.artifacts).toEqual([{ path: "notes.md", kind: "report", bytes: 14 }]);
    const artifact = result.report.artifacts[0]!;
    const read = readArtifact(config.workspace, artifact);
    expect(read.path).toBe("notes.md");
    expect(read.content).toBe("artifact body\n");
  });

  it("rejects a path outside the workspace", () => {
    try {
      validateArtifact(workspace.dir, { path: "../escape.txt" });
    } catch (error) {
      expect(error).toMatchObject({ code: "artifact_outside_workspace" });
      return;
    }
    throw new Error("expected validateArtifact to throw");
  });

  it("rejects a missing file", () => {
    try {
      validateArtifact(workspace.dir, { path: "nope.txt" });
    } catch (error) {
      expect(error).toMatchObject({ code: "artifact_missing" });
      return;
    }
    throw new Error("expected validateArtifact to throw");
  });

  it("rejects a directory path", () => {
    mkdirSync(join(workspace.dir, "dist"), { recursive: true });
    try {
      validateArtifact(workspace.dir, { path: "dist" });
    } catch (error) {
      expect(error).toMatchObject({ code: "artifact_not_file" });
      return;
    }
    throw new Error("expected validateArtifact to throw");
  });
});
