import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discoverSkills, listSkills, loadInstructions, loadSkill } from "@harness/core";
import { runSkillsCommand } from "@harness/cli/skills";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function skillMarkdown(name: string, description: string, body: string, extra: string[] = []): string {
  return ["---", `name: ${name}`, `description: ${description}`, ...extra, "---", body].join("\n");
}

let workspace: TestWorkspace;
let home: string;

beforeEach(() => {
  workspace = createWorkspace();
  home = join(workspace.dir, "home");
});

afterEach(() => workspace.cleanup());

async function capture(run: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const originalOut = process.stdout.write.bind(process.stdout);
  const originalErr = process.stderr.write.bind(process.stderr);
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
    process.stdout.write = originalOut;
    process.stderr.write = originalErr;
  }
}

describe("skills", () => {
  it("finds the three roots in priority order and marks where each skill came from", () => {
    write(join(home, ".harness", "skills", "deploy", "SKILL.md"), skillMarkdown("deploy", "global deploy", "GLOBAL BODY"));
    write(join(home, ".harness", "skills", "shared", "SKILL.md"), skillMarkdown("shared", "global shared", "SHARED BODY"));
    write(join(workspace.dir, "skills", "deploy", "SKILL.md"), skillMarkdown("deploy", "repo deploy", "REPO BODY"));
    write(join(workspace.dir, "skills", "release", "SKILL.md"), skillMarkdown("release", "repo release", "RELEASE BODY"));
    write(
      join(workspace.dir, ".harness", "skills", "deploy", "SKILL.md"),
      skillMarkdown("deploy", "workspace deploy", "WORKSPACE BODY"),
    );

    const found = discoverSkills({ workspace: workspace.dir, home });

    expect(found.invalid).toEqual([]);
    expect(found.skills.map((skill) => skill.name)).toEqual(["deploy", "release", "shared"]);
    expect(found.skills.find((skill) => skill.name === "deploy")).toMatchObject({
      source: "workspace",
      description: "workspace deploy",
    });
    expect(found.skills.find((skill) => skill.name === "release")).toMatchObject({ source: "repo" });
    expect(found.skills.find((skill) => skill.name === "shared")).toMatchObject({ source: "global" });
    // the shadowed copy is not listed twice and the winner's body is the one loaded
    expect(listSkills(workspace.dir).map((skill) => skill.name)).toEqual(["deploy", "release"]);
    expect(loadSkill(workspace.dir, "deploy").content).toContain("WORKSPACE BODY");
  });

  it("reports a SKILL.md without a description as skill_invalid and names the file", () => {
    const broken = join(workspace.dir, "skills", "deploy", "SKILL.md");
    write(broken, ["---", "name: deploy", "---", "body"].join("\n"));

    const found = discoverSkills({ workspace: workspace.dir, home });
    expect(found.skills).toEqual([]);
    expect(found.invalid).toHaveLength(1);
    expect(found.invalid[0]).toMatchObject({ path: broken, code: "skill_invalid" });
    expect(found.invalid[0]!.reason).toContain("description");

    expect(() => loadSkill(workspace.dir, "deploy")).toThrowError(/missing description/);
    try {
      loadSkill(workspace.dir, "deploy");
      throw new Error("expected loadSkill to throw");
    } catch (error) {
      expect((error as { code?: unknown }).code).toBe("skill_invalid");
    }
  });

  it("injects only the name and description, never the body", () => {
    write(
      join(workspace.dir, "skills", "deploy", "SKILL.md"),
      skillMarkdown("deploy", "Ship the service and verify /health", "STEP-ONE-SECRET-BODY"),
    );

    const loaded = loadInstructions({ workspace: workspace.dir, home });

    expect(loaded.skills).toHaveLength(1);
    expect(loaded.text).toContain("deploy: Ship the service and verify /health");
    expect(loaded.text).not.toContain("STEP-ONE-SECRET-BODY");
    expect(loaded.invalidSkills).toEqual([]);
  });

  it("marks a skill as relevant when its `when` matches the target path", () => {
    write(
      join(workspace.dir, "skills", "api", "SKILL.md"),
      skillMarkdown("api", "Add an endpoint the house way", "API BODY", ['when: ["src/api/**"]']),
    );

    const hit = loadInstructions({ workspace: workspace.dir, home, targetPath: "src/api/users.ts" });
    expect(hit.skills[0]).toMatchObject({ relevant: true, matchedWhen: "src/api/**" });
    expect(hit.text).toContain("【相关");
    expect(hit.text).toContain("src/api/**");

    const miss = loadInstructions({ workspace: workspace.dir, home, targetPath: "src/web/page.ts" });
    expect(miss.skills[0]!.relevant).toBeUndefined();
    expect(miss.text).not.toContain("【相关");
  });

  it("prints the body of one skill with skills show", async () => {
    write(
      join(workspace.dir, "skills", "deploy", "SKILL.md"),
      skillMarkdown("deploy", "Ship the service", "# deploy\nrun pnpm build then smoke"),
    );

    const shown = await capture(() => runSkillsCommand(["show", "deploy", "--cwd", workspace.dir]));
    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain("run pnpm build then smoke");
    expect(shown.stdout).not.toContain("description: Ship the service");

    const listed = await capture(() => runSkillsCommand(["list", "--cwd", workspace.dir]));
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain("deploy");
    expect(listed.stdout).toContain("repo");
  });

  it("keeps the working skills when one file is broken", async () => {
    write(join(workspace.dir, "skills", "broken", "SKILL.md"), "no frontmatter here");
    write(join(workspace.dir, "skills", "good", "SKILL.md"), skillMarkdown("good", "still works", "GOOD BODY"));

    const found = discoverSkills({ workspace: workspace.dir, home });
    expect(found.skills.map((skill) => skill.name)).toEqual(["good"]);
    expect(found.invalid).toHaveLength(1);
    expect(found.invalid[0]!.reason).toContain("frontmatter");

    const listed = await capture(() => runSkillsCommand(["list", "--cwd", workspace.dir, "--json"]));
    expect(listed.code).toBe(0);
    const body = JSON.parse(listed.stdout.trim()) as { skills: unknown[]; invalid: unknown[] };
    expect(body.skills).toHaveLength(1);
    expect(body.invalid).toHaveLength(1);
    expect((body.invalid[0] as { code: string }).code).toBe("skill_invalid");

    const missing = await capture(() => runSkillsCommand(["show", "nope", "--cwd", workspace.dir]));
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("unknown skill");
  });
});
