import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listSkills, loadInstructions, loadSkill, matchesGlob } from "@harness/core";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

/** Global skills live under `home`; tests never read the developer's own ~/.harness. */
let HOME = "";

describe("instructions", () => {
  let workspace: TestWorkspace;

  beforeEach(() => {
    workspace = createWorkspace();
    HOME = join(workspace.dir, "home");
  });

  afterEach(() => workspace.cleanup());

  it("orders layers from session down to the built-in default", () => {
    const globalPath = join(workspace.dir, "global", "AGENTS.md");
    write(globalPath, "global rule: prefer pnpm");
    write(join(workspace.dir, "AGENTS.md"), "project rule: run tests before commit");
    write(join(workspace.dir, "src", "AGENTS.md"), "src rule: keep modules small");
    write(join(workspace.dir, "src", "api", "AGENTS.md"), "api rule: validate every input");

    const loaded = loadInstructions({
      workspace: workspace.dir,
      home: HOME,
      targetPath: "src/api/users.ts",
      globalPath,
      sessionInstructions: ["session rule: answer in Chinese"],
    });

    expect(loaded.layers.map((layer) => layer.source)).toEqual([
      "session",
      "directory",
      "directory",
      "project",
      "global",
      "default",
    ]);
    expect(loaded.layers[1]?.label).toContain("src/api/AGENTS.md");
    expect(loaded.layers[2]?.label).toContain("src/AGENTS.md");
    for (let index = 1; index < loaded.layers.length; index += 1) {
      expect(loaded.layers[index]!.priority).toBeLessThan(loaded.layers[index - 1]!.priority);
    }
    expect(loaded.text).toContain("session rule: answer in Chinese");
    expect(loaded.text).toContain("api rule: validate every input");
    expect(loaded.text).toContain("global rule: prefer pnpm");
    expect(loaded.text).toContain("built-in default");
  });

  it("applies a scoped rule only when the target path matches", () => {
    write(
      join(workspace.dir, ".harness", "rules", "api.md"),
      ["---", 'paths: ["src/api/**"]', "---", "api rule body: never log tokens"].join("\n"),
    );

    const hit = loadInstructions({ workspace: workspace.dir, home: HOME, targetPath: "src/api/users.ts" });
    expect(hit.layers.some((layer) => layer.source === "rule")).toBe(true);
    expect(hit.text).toContain("api rule body: never log tokens");

    const miss = loadInstructions({ workspace: workspace.dir, home: HOME, targetPath: "src/web/page.ts" });
    expect(miss.layers.some((layer) => layer.source === "rule")).toBe(false);
    expect(miss.text).not.toContain("api rule body");
  });

  it("skips a glob rule when the pattern does not match", () => {
    write(
      join(workspace.dir, ".harness", "rules", "docs.md"),
      ["---", "paths:", "  - docs/**", "---", "docs rule body"].join("\n"),
    );
    expect(matchesGlob("docs/**", "docs/architecture/x.md")).toBe(true);
    expect(matchesGlob("docs/**", "src/docs/x.md")).toBe(false);

    const loaded = loadInstructions({ workspace: workspace.dir, home: HOME, targetPath: "src/index.ts" });
    expect(loaded.layers.some((layer) => layer.source === "rule")).toBe(false);

    const withoutTarget = loadInstructions({ workspace: workspace.dir, home: HOME });
    expect(withoutTarget.layers.some((layer) => layer.source === "rule")).toBe(false);
  });

  it("truncates low priority layers and marks them in the context", () => {
    write(join(workspace.dir, "AGENTS.md"), "project rule line about conventions\n".repeat(80));
    const loaded = loadInstructions({ workspace: workspace.dir, home: HOME, budgetTokens: 40 });

    expect(loaded.skipped.length).toBeGreaterThan(0);
    expect(loaded.skipped.some((item) => item.label.includes("project AGENTS.md"))).toBe(true);
    expect(loaded.text).toContain("truncated");
    expect(loaded.text).toContain("not loaded");
    expect(loaded.text).toContain("project AGENTS.md");
    expect(loaded.tokens).toBeLessThanOrEqual(40);
    expect(loaded.layers.reduce((total, layer) => total + layer.tokens, 0)).toBeLessThanOrEqual(40);
  });

  it("injects only the skill index and loads the body on demand", () => {
    write(
      join(workspace.dir, "skills", "deploy", "SKILL.md"),
      [
        "---",
        "name: deploy",
        "description: Ship the service and verify the health endpoint",
        "---",
        "# deploy",
        "SECRET-BODY-CONTENT",
      ].join("\n"),
    );

    const loaded = loadInstructions({ workspace: workspace.dir, home: HOME });
    expect(loaded.skills).toHaveLength(1);
    expect(loaded.text).toContain("deploy");
    expect(loaded.text).toContain("Ship the service and verify the health endpoint");
    expect(loaded.text).not.toContain("SECRET-BODY-CONTENT");

    const skill = loadSkill(workspace.dir, "deploy");
    expect(skill.content).toContain("SECRET-BODY-CONTENT");
    expect(listSkills(workspace.dir)).toHaveLength(1);
    expect(() => loadSkill(workspace.dir, "missing")).toThrowError(/unknown skill/);
  });

  it("runs on an empty workspace with only the built-in default", () => {
    const loaded = loadInstructions({ workspace: workspace.dir, home: HOME });

    expect(loaded.layers.map((layer) => layer.source)).toEqual(["default"]);
    expect(loaded.skipped).toEqual([]);
    expect(loaded.skills).toEqual([]);
    expect(loaded.text).toContain("Never print, commit or copy secrets");
  });
});
