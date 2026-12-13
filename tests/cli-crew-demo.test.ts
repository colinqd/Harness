import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { runCrewCommand } from "@harness/cli/crew";
import { createWorkspace } from "./helpers.js";

describe("crew CLI and demo", () => {
  it("prints the crew Report conclusion", async () => {
    const workspace = createWorkspace();
    try {
      const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      try {
        const code = await runCrewCommand(["new", "summarize the repo", "--cwd", workspace.dir]);
        const output = spy.mock.calls.map((call) => String(call[0])).join("");
        expect(code).toBe(0);
        expect(output).toContain("thread");
        expect(output).toContain("conclusion");
        expect(output).toContain("mock provider received");
      } finally {
        spy.mockRestore();
      }
    } finally {
      workspace.cleanup();
    }
  });

  it("runs the demo end to end and prints five stages", () => {
    const output = execFileSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/demo.ts"], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 120_000,
    });
    for (const stage of ["[1/5]", "[2/5]", "[3/5]", "[4/5]", "[5/5]"]) {
      expect(output).toContain(stage);
    }
    expect(output).toContain("subagent report:");
    expect(output).toContain("fast-forward merged");
  });
});
