import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  Agent,
  MockProvider,
  PermissionEngine,
  SessionStore,
  ToolRegistry,
  createDefaultRegistry,
  createSafetyPolicy,
  discoverSkills,
  loadPlugins,
} from "@harness/core";
import { initFiles, runInitCommand } from "@harness/cli/init";
import { createWorkspace, testConfig, type TestWorkspace } from "./helpers.js";

let workspace: TestWorkspace;

beforeEach(() => {
  workspace = createWorkspace();
  writeFileSync(join(workspace.dir, "README.md"), "harness makes one turn trustworthy\nsecond line\n", "utf8");
});

afterEach(() => workspace.cleanup());

async function capture(run: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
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

function init(argv: string[] = []) {
  return capture(() => runInitCommand(["--cwd", workspace.dir, ...argv]));
}

describe("harness init", () => {
  it("writes the whole skeleton a new user can copy from", async () => {
    const result = await init(["--yes"]);

    expect(result.code).toBe(0);
    for (const file of initFiles()) {
      expect(existsSync(join(workspace.dir, file.path)), `${file.path} missing`).toBe(true);
    }
    const config = JSON.parse(readFileSync(join(workspace.dir, ".harness", "config.json"), "utf8")) as {
      safety: { mode: string };
      allowedCommands: string[];
      allowedPaths: string[];
      allowedTools: string[];
      $comment: string;
    };
    expect(config.safety).toEqual({ mode: "standard" });
    // Test runners only: they execute the project's own tests. A bare "node" is
    // deliberately absent — it would grant every script in the repository.
    expect(config.allowedCommands).toEqual(["npm test", "node --test", "npx vitest run"]);
    // A gate that merges anything is a gate nobody configured: the template pins the
    // three trees a change is normally allowed to touch.
    expect(config.allowedPaths).toEqual(["src/**", "tests/**", "docs/**"]);
    expect(config.$comment).toContain("allowedPaths");
    // A fresh workspace grants nothing: the comment mentions spawn_subagent, the
    // array must stay empty so standard safety is not silently permissive.
    expect(config.allowedTools).toEqual([]);
    expect(config.$comment).toContain("spawn_subagent");
    expect(config.$comment).not.toContain("bash");
    expect(config.$comment).toContain("test runners");
    expect(JSON.parse(readFileSync(join(workspace.dir, ".harness", "mcp.json"), "utf8"))).toEqual({ servers: [] });

    const skill = readFileSync(join(workspace.dir, ".harness", "skills", "example", "SKILL.md"), "utf8");
    expect(skill).toContain("name: example");
    expect(skill).toContain("description:");
    expect(skill).toContain("when:");

    expect(result.stdout).toContain("+ .harness/plugins/example.mjs");
    expect(result.stdout).toContain("harness skills list");
    expect(result.stdout).toContain(".harness/sessions/");
  });

  it("leaves existing files alone", async () => {
    mkdirSync(join(workspace.dir, ".harness"), { recursive: true });
    writeFileSync(join(workspace.dir, ".harness", "AGENTS.md"), "# my own rules\n", "utf8");

    const result = await init(["--yes"]);

    expect(result.code).toBe(0);
    expect(readFileSync(join(workspace.dir, ".harness", "AGENTS.md"), "utf8")).toBe("# my own rules\n");
    expect(result.stdout).toContain("left alone");
    expect(existsSync(join(workspace.dir, ".harness", "plugins", "example.mjs"))).toBe(true);
  });

  it("overwrites everything with --force", async () => {
    mkdirSync(join(workspace.dir, ".harness"), { recursive: true });
    writeFileSync(join(workspace.dir, ".harness", "AGENTS.md"), "# stale rules\n", "utf8");

    const result = await init(["--yes", "--force"]);

    expect(result.code).toBe(0);
    expect(readFileSync(join(workspace.dir, ".harness", "AGENTS.md"), "utf8")).toContain("Run `pnpm test`");
  });

  it("produces a skill and a plugin that the loaders see immediately", async () => {
    await init(["--yes"]);

    const skills = discoverSkills({ workspace: workspace.dir, home: join(workspace.dir, "home") });
    expect(skills.invalid).toEqual([]);
    expect(skills.skills.map((skill) => skill.name)).toEqual(["example"]);
    expect(skills.skills[0]).toMatchObject({ source: "workspace", when: ["src/**"] });

    const plugins = await loadPlugins(workspace.dir);
    expect(plugins.invalid).toEqual([]);
    expect(plugins.plugins[0]).toMatchObject({ name: "example", status: "ok", toolCount: 1 });
    expect(plugins.tools.map((tool) => tool.name)).toEqual(["plugin__example__word_count"]);
  });

  it("is idempotent: a second run writes nothing and still exits 0", async () => {
    const first = await init(["--yes"]);
    expect(first.code).toBe(0);
    const configBefore = readFileSync(join(workspace.dir, ".harness", "config.json"), "utf8");

    const second = await init(["--yes"]);

    expect(second.code).toBe(0);
    expect(second.stdout).toContain("nothing to write");
    expect(readFileSync(join(workspace.dir, ".harness", "config.json"), "utf8")).toBe(configBefore);
  });

  it("lets the mock provider drive the generated word_count tool", async () => {
    await init(["--yes"]);
    const plugins = await loadPlugins(workspace.dir);
    const config = testConfig(workspace.dir);
    const session = new SessionStore(config.sessionDir).create({
      workspace: config.workspace,
      provider: "mock",
      model: "mock-1",
    });
    const registry = createDefaultRegistry({ maxOutputChars: 10_000 });
    for (const tool of plugins.tools) registry.register(tool);

    const agent = new Agent({
      config,
      provider: new MockProvider(),
      tools: registry,
      permissions: new PermissionEngine({ policy: createSafetyPolicy({ mode: "permissive" }) }),
      session,
    });
    const result = await agent.runTurn("word count of README.md");

    expect(result.reason).toBe("completed");
    const toolResult = session.events.find((event) => event.type === "tool_result");
    expect(toolResult).toMatchObject({ type: "tool_result", name: "plugin__example__word_count", ok: true });
    expect(toolResult && "content" in toolResult ? toolResult.content : "").toBe("7 words in README.md");

    // the generated guard keeps file reads inside the workspace
    const tool = plugins.tools[0]!;
    const escape = await tool.execute(
      { path: "../../etc/passwd" },
      { workspace: workspace.dir, sessionId: "s", overflowDir: join(workspace.dir, ".harness", "overflow") },
    );
    expect(escape.isError).toBe(true);
    expect(escape.content).toContain("outside the workspace");
  });
});
