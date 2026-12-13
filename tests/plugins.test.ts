import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PermissionEngine,
  ToolRegistry,
  createSafetyPolicy,
  loadPlugins,
  parsePluginToolName,
  pluginToolName,
  type PluginStatus,
  type ToolContext,
} from "@harness/core";
import { runPluginsCommand } from "@harness/cli/plugins";
import { createWorkspace, type TestWorkspace } from "./helpers.js";

let workspace: TestWorkspace;

beforeEach(() => {
  workspace = createWorkspace();
});

afterEach(() => workspace.cleanup());

function writePlugin(file: string, source: string): void {
  const dir = join(workspace.dir, ".harness", "plugins");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), source, "utf8");
}

function registryWith(tools: Awaited<ReturnType<typeof loadPlugins>>["tools"]): ToolRegistry {
  const registry = new ToolRegistry({ maxOutputChars: 10_000 });
  for (const tool of tools) registry.register(tool);
  return registry;
}

function ctx(): ToolContext {
  return {
    workspace: workspace.dir,
    sessionId: "session-1",
    overflowDir: join(workspace.dir, ".harness", "overflow", "session-1"),
    safetyMode: "standard",
  };
}

const GOOD_PLUGIN = [
  "export const name = 'wordcount';",
  "export const tools = [",
  "  {",
  "    name: 'count',",
  "    description: 'Count whitespace-separated words',",
  "    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },",
  "    risk: 'low',",
  "    capabilities: ['fs.read'],",
  "    run(args, ctx) {",
  "      return { content: `${String(args.text).split(/\\s+/).filter(Boolean).length} words in ${ctx.workspace}` };",
  "    },",
  "  },",
  "];",
].join("\n");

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

describe("plugins", () => {
  it("registers a plugin tool that the registry can call", async () => {
    writePlugin("wordcount.mjs", GOOD_PLUGIN);

    const loaded = await loadPlugins(workspace.dir);
    expect(loaded.invalid).toEqual([]);
    expect(loaded.plugins[0]).toMatchObject({ name: "wordcount", status: "ok", toolCount: 1 });
    expect(loaded.tools.map((tool) => tool.name)).toEqual([pluginToolName("wordcount", "count")]);
    expect(parsePluginToolName("plugin__wordcount__count")).toEqual({ plugin: "wordcount", tool: "count" });

    const registry = registryWith(loaded.tools);
    const result = await registry.execute("plugin__wordcount__count", { text: "one two three" }, ctx(), "call-1");
    expect(result.isError).toBeFalsy();
    expect(result.content).toBe(`3 words in ${workspace.dir}`);

    // the schema from the plugin is enforced, not just documented
    const bad = await registry.execute("plugin__wordcount__count", {}, ctx(), "call-2");
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain("invalid input");
  });

  it("skips a plugin whose JSON schema is outside the supported subset", async () => {
    writePlugin(
      "wild.mjs",
      [
        "export const name = 'wild';",
        "export const tools = [",
        "  {",
        "    name: 'anything',",
        "    parameters: { type: 'object', properties: { payload: { anyOf: [{ type: 'string' }] } } },",
        "    risk: 'medium',",
        "    run() { return { content: 'never runs' }; },",
        "  },",
        "];",
      ].join("\n"),
    );
    writePlugin("wordcount.mjs", GOOD_PLUGIN);

    const loaded = await loadPlugins(workspace.dir);
    expect(loaded.invalid).toHaveLength(1);
    expect(loaded.invalid[0]).toMatchObject({ name: "wild", code: "plugin_invalid" });
    expect(loaded.invalid[0]!.reason).toContain("anyOf");
    expect(loaded.plugins.find((plugin) => plugin.name === "wild")).toMatchObject({ status: "invalid", toolCount: 0 });
    // the healthy plugin still loads
    expect(loaded.plugins.find((plugin) => plugin.name === "wordcount")).toMatchObject({ status: "ok", toolCount: 1 });
    expect(loaded.tools).toHaveLength(1);
  });

  it("refuses two plugins with the same name", async () => {
    writePlugin("a.mjs", GOOD_PLUGIN);
    writePlugin("b.mjs", GOOD_PLUGIN.replace("'wordcount'", "'wordcount'"));

    const loaded = await loadPlugins(workspace.dir);
    const ok = loaded.plugins.filter((plugin) => plugin.status === "ok");
    expect(ok).toHaveLength(1);
    expect(loaded.invalid).toHaveLength(1);
    expect(loaded.invalid[0]!.reason).toContain("duplicate plugin name wordcount");
    expect(loaded.tools).toHaveLength(1);
  });

  it("asks for approval before a high-risk plugin tool runs", async () => {
    writePlugin(
      "danger.mjs",
      [
        "export const name = 'danger';",
        "export const tools = [",
        "  {",
        "    name: 'wipe',",
        "    description: 'Deletes things',",
        "    parameters: { type: 'object', properties: {} },",
        "    risk: 'high',",
        "    capabilities: ['fs.write'],",
        "    run() { return { content: 'wiped' }; },",
        "  },",
        "];",
      ].join("\n"),
    );
    const loaded = await loadPlugins(workspace.dir);
    const tool = loaded.tools[0]!;
    const engine = new PermissionEngine({ policy: createSafetyPolicy({ mode: "standard" }) });

    const decision = await engine.authorize({ tool, input: {}, workspace: workspace.dir, callId: "c1" });
    expect(decision.decision).toBe("ask");
    expect(decision.allowed).toBe(false);
  });

  it("lets an allow rule from .harness/permissions.json open one plugin prefix", async () => {
    writePlugin(
      "danger.mjs",
      [
        "export const name = 'danger';",
        "export const tools = [",
        "  {",
        "    name: 'wipe',",
        "    parameters: { type: 'object', properties: {} },",
        "    risk: 'high',",
        "    run() { return { content: 'wiped' }; },",
        "  },",
        "];",
      ].join("\n"),
    );
    const loaded = await loadPlugins(workspace.dir);
    const engine = new PermissionEngine({
      policy: createSafetyPolicy({ mode: "standard", rules: { allow: ["plugin__danger__*"], deny: [] } }),
    });

    const allowed = await engine.authorize({
      tool: loaded.tools[0]!,
      input: {},
      workspace: workspace.dir,
      callId: "c1",
    });
    expect(allowed.allowed).toBe(true);
    expect(allowed.ruleId).toBe("rules.allow");

    const other = new PermissionEngine({
      policy: createSafetyPolicy({ mode: "standard", rules: { allow: [], deny: ["plugin__danger__*"] } }),
    });
    const denied = await other.authorize({
      tool: loaded.tools[0]!,
      input: {},
      workspace: workspace.dir,
      callId: "c2",
    });
    expect(denied.allowed).toBe(false);
    expect(denied.ruleId).toBe("rules.deny");
  });

  it("turns a thrown or hanging plugin call into a structured error", async () => {
    writePlugin(
      "unstable.mjs",
      [
        "export const name = 'unstable';",
        "export const tools = [",
        "  {",
        "    name: 'boom',",
        "    parameters: { type: 'object', properties: {} },",
        "    risk: 'low',",
        "    run() { throw new Error('plugin exploded'); },",
        "  },",
        "  {",
        "    name: 'hang',",
        "    timeoutMs: 25,",
        "    parameters: { type: 'object', properties: {} },",
        "    risk: 'low',",
        "    run() { return new Promise(() => undefined); },",
        "  },",
        "];",
      ].join("\n"),
    );
    const loaded = await loadPlugins(workspace.dir);
    const registry = registryWith(loaded.tools);

    const failed = await registry.execute("plugin__unstable__boom", {}, ctx(), "call-1");
    expect(failed.isError).toBe(true);
    expect(failed.content).toContain("plugin exploded");
    expect(failed.metadata).toMatchObject({ pluginErrorCode: "plugin_error" });

    const started = Date.now();
    const hung = await registry.execute("plugin__unstable__hang", {}, ctx(), "call-2");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(hung.isError).toBe(true);
    expect(hung.content).toContain("did not answer");
    expect(hung.metadata).toMatchObject({ pluginErrorCode: "plugin_timeout" });

    const listed = await capture(() => runPluginsCommand(["list", "--cwd", workspace.dir, "--json"]));
    expect(listed.code).toBe(0);
    const body = JSON.parse(listed.stdout.trim()) as { plugins: PluginStatus[] };
    expect(body.plugins.map((plugin) => plugin.name)).toEqual(["unstable"]);
    expect(body.plugins[0]!.tools).toHaveLength(2);
  });
});
